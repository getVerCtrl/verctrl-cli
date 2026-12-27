import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalYaml, type ModelRef, type Provider, sha256Hex } from '@verctrl/core';
import { z } from 'zod';
import type { CacheStore } from './cache.js';
import {
  assumedPrice,
  DEFAULT_ROLE_MODELS,
  DEFAULT_SIM_MODELS,
  hasCredentials,
  hostAllowed,
  hostHelp,
  type Price,
  priceFor,
  ROLE_MODEL_ENV,
} from './defaults.js';
import { anthropicProvider } from './providers/anthropic.js';
import { googleProvider } from './providers/google.js';
import { openaiProvider } from './providers/openai.js';
import { scriptedProvider } from './providers/scripted.js';
import { keyNameFor } from './services.js';
import type { CallRecord, LlmRequest, LlmResponse, ProviderClient } from './types.js';

export type LlmMode = 'live' | 'replay';

/** How to give verCtrl a key for each provider, in plain words. */
const KEY_HELP: Partial<Record<Provider, string>> = {
  anthropic: 'set ANTHROPIC_API_KEY (or run `ant auth login`)',
  openai: 'set OPENAI_API_KEY',
  google: 'set GEMINI_API_KEY (or GOOGLE_API_KEY)',
};

export const keyHelp = (p: Provider, baseUrl?: string) => {
  const name = keyNameFor(baseUrl);
  return KEY_HELP[p] ?? (name ? `set ${name}` : 'set its API key');
};
/** What to call the place a model runs at. */
export const placeOf = (p: Provider, baseUrl?: string) =>
  p === 'openai-compatible' && baseUrl && URL.canParse(baseUrl) ? new URL(baseUrl).hostname : p;

/** A model call was needed but no key for its provider is set: say which key, instead of an SDK error. */
export class MissingCredentialsError extends Error {
  constructor(
    public readonly provider: Provider,
    public readonly purpose: string,
    baseUrl?: string,
  ) {
    super(
      `verCtrl needs ${/^[aeiou]/.test(placeOf(provider, baseUrl)) ? 'an' : 'a'} ${placeOf(provider, baseUrl)} key for this (${purpose.replaceAll('_', ' ')}): ${keyHelp(provider, baseUrl)}. ` +
        "To use another provider for verCtrl's own models, set eval.judge (and eval.counterparty) in .verctrl/config.yaml.",
    );
    this.name = 'MissingCredentialsError';
  }
}

export class BudgetExceededError extends Error {
  constructor(
    public readonly spent: number,
    public readonly budget: number,
  ) {
    super(`model budget of $${budget.toFixed(2)} reached ($${spent.toFixed(4)} spent)`);
  }
}

export class ReplayMissError extends Error {
  constructor(hash: string) {
    super(`no recorded response for request ${hash.slice(0, 12)} and replay mode forbids live calls`);
  }
}

export interface LlmClientOptions {
  cache?: CacheStore;
  /** replay: only cached responses, never the network. Set by VERCTRL_LLM_MODE=replay in CI. */
  mode?: LlmMode;
  budgetUsd?: number;
  providers?: Partial<Record<Provider, ProviderClient>>;
  onCall?: (record: CallRecord) => void;
  /** Count a model with no known price at a cautious one, so the budget holds. Still reported as unpriced. */
  assumePrices?: boolean;
  /** Refuse an address that is neither a well-known service nor allowed by VERCTRL_ALLOW_HOST. */
  guardHosts?: boolean;
}

export interface LlmStats {
  calls: number;
  cached_calls: number;
  cost_usd: number;
  unpriced_calls: number;
  input_tokens: number;
  output_tokens: number;
  by_purpose: Record<string, { calls: number; cached: number; cost_usd: number }>;
}

export interface Usage {
  calls: number;
  cached_calls: number;
  cost_usd: number;
}
const usageScope = new AsyncLocalStorage<Usage>();

/**
 * Runs `fn` and counts the model calls it makes itself. Chats run side by side on one client, so
 * comparing the client's totals before and after would count every other chat's calls too.
 */
export async function trackUsage<T>(fn: () => Promise<T>): Promise<{ value: T; usage: Usage }> {
  const usage: Usage = { calls: 0, cached_calls: 0, cost_usd: 0 };
  return { value: await usageScope.run(usage, fn), usage };
}

/** The request fields that decide the response. `purpose` is accounting only and not part of the key, see also `answer_schema`. */
export function requestHash(req: LlmRequest): string {
  const { purpose: _purpose, answer_schema: _schema, ...rest } = req;
  return sha256Hex(canonicalYaml(rest));
}

export class LlmClient {
  readonly stats: LlmStats = {
    calls: 0,
    cached_calls: 0,
    cost_usd: 0,
    unpriced_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    by_purpose: {},
  };
  readonly records: CallRecord[] = [];
  private readonly providers: Partial<Record<Provider, ProviderClient>>;
  private readonly inflight = new Map<string, Promise<LlmResponse>>();
  private budgetUsd: number;

  constructor(private readonly opts: LlmClientOptions = {}) {
    this.budgetUsd = opts.budgetUsd ?? Number.POSITIVE_INFINITY;
    this.providers = {
      anthropic: anthropicProvider(),
      openai: openaiProvider(),
      'openai-compatible': openaiProvider(),
      google: googleProvider(),
      fixture: scriptedProvider(),
      ...opts.providers,
    };
  }

  get mode(): LlmMode {
    return this.opts.mode ?? (process.env.VERCTRL_LLM_MODE === 'replay' ? 'replay' : 'live');
  }

  setBudget(usd: number): void {
    this.budgetUsd = usd;
  }

  remainingBudget(): number {
    return this.budgetUsd - this.stats.cost_usd;
  }

  async complete(req: LlmRequest): Promise<LlmResponse & { cached: boolean; hash: string }> {
    const hash = requestHash(req);
    const purpose = req.purpose ?? 'other';
    const cachedRaw = await this.opts.cache?.get(hash);
    if (cachedRaw) {
      const res = JSON.parse(cachedRaw) as LlmResponse;
      this.account(req, res, hash, purpose, true, 0);
      return { ...res, cached: true, hash };
    }
    if (this.mode === 'replay') throw new ReplayMissError(hash);
    if (this.stats.cost_usd >= this.budgetUsd)
      throw new BudgetExceededError(this.stats.cost_usd, this.budgetUsd);

    // Identical concurrent requests share one call.
    let pending = this.inflight.get(hash);
    const owner = !pending;
    if (!pending) {
      const provider = this.providers[req.provider];
      if (!provider) throw new Error(`no client for provider ${req.provider}`);
      // Our own SDK clients only: injected providers (an org's own key, tests) carry their credentials.
      if (
        !this.opts.providers?.[req.provider] &&
        !hasCredentials(req.provider, process.env, undefined, req.base_url)
      )
        throw new MissingCredentialsError(req.provider, purpose, req.base_url);
      if (this.opts.guardHosts && req.base_url && !hostAllowed(req.base_url))
        throw new Error(hostHelp(req.base_url));
      pending = provider.complete(req);
      this.inflight.set(hash, pending);
    }
    const started = Date.now();
    try {
      const res = await pending;
      if (owner) {
        await this.opts.cache?.set(hash, JSON.stringify(res));
        this.account(req, res, hash, purpose, false, Date.now() - started);
      } else {
        this.account(req, res, hash, purpose, true, 0);
      }
      return { ...res, cached: !owner, hash };
    } finally {
      if (owner) this.inflight.delete(hash);
    }
  }

  /**
   * Asks for JSON matching a zod schema. The model gets no tools; output is parsed and validated,
   * with one corrective retry. Used for the judge, the counterparty and goal extraction.
   */
  async completeJson<T>(asked: LlmRequest, schema: z.ZodType<T>): Promise<{ value: T; cached: boolean }> {
    const req = { ...asked, answer_schema: asked.answer_schema ?? schemaOf(schema) };
    const instruction = '\n\nRespond with a single JSON object only, no prose and no code fences.';
    const first = await this.complete({ ...req, tools: [], system: `${req.system ?? ''}${instruction}` });
    const parsed = parseJson(first.text, schema);
    if (parsed.ok) return { value: parsed.value, cached: first.cached };
    const retry = await this.complete({
      ...req,
      tools: [],
      system: `${req.system ?? ''}${instruction}`,
      messages: [
        ...req.messages,
        { role: 'assistant', content: [{ type: 'text', text: first.text }] },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `That was not valid: ${parsed.error}. Reply with the corrected JSON object only.`,
            },
          ],
        },
      ],
    });
    const second = parseJson(retry.text, schema);
    if (second.ok) return { value: second.value, cached: retry.cached };
    throw new Error(`model did not return valid JSON after a retry: ${second.error}`);
  }

  private account(
    req: LlmRequest,
    res: LlmResponse,
    hash: string,
    purpose: string,
    cached: boolean,
    latency: number,
  ) {
    const price = priceFor(req.provider, req.model);
    const rate =
      price ?? (this.opts.assumePrices ? assumedPrice(req.provider, req.model, req.base_url) : null);
    const cost = cached || !rate ? 0 : callCost(res.usage, rate);
    const s = this.stats;
    const mine = usageScope.getStore();
    if (mine) {
      if (cached) mine.cached_calls++;
      else mine.calls++;
      mine.cost_usd += cost;
    }
    s.by_purpose[purpose] ??= { calls: 0, cached: 0, cost_usd: 0 };
    const p = s.by_purpose[purpose] as { calls: number; cached: number; cost_usd: number };
    if (cached) {
      s.cached_calls++;
      p.cached++;
    } else {
      s.calls++;
      p.calls++;
      s.cost_usd += cost;
      p.cost_usd += cost;
      s.input_tokens += res.usage.input_tokens;
      s.output_tokens += res.usage.output_tokens;
      if (!price) s.unpriced_calls++;
    }
    const record: CallRecord = {
      hash,
      provider: req.provider,
      model: req.model,
      purpose,
      input_tokens: res.usage.input_tokens,
      output_tokens: res.usage.output_tokens,
      cost_usd: cost,
      priced: !!price,
      latency_ms: latency,
      cached,
      at: new Date().toISOString(),
    };
    this.records.push(record);
    this.opts.onCall?.(record);
  }
}

function schemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return rest;
}

function parseJson<T>(
  text: string,
  schema: z.ZodType<T>,
): { ok: true; value: T } | { ok: false; error: string } {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) return { ok: false, error: 'no JSON object found' };
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'invalid JSON' };
  }
  const r = schema.safeParse(raw);
  return r.success
    ? { ok: true, value: r.data }
    : {
        ok: false,
        error: r.error.issues.map((i) => `${i.path.join('.') || 'the reply'}: ${i.message}`).join('; '),
      };
}

/** USD for one call; cached input tokens (part of input_tokens) are priced at the cached rate. */
export function callCost(usage: LlmResponse['usage'], price: Price): number {
  const cached = Math.min(usage.cached_input_tokens ?? 0, usage.input_tokens);
  return (
    ((usage.input_tokens - cached) * price.input +
      cached * (price.cached ?? price.input) +
      usage.output_tokens * price.output) /
    1e6
  );
}

/**
 * Resolves a config model reference to a concrete model id: `name`, then the env var named by
 * `name_env`, then (for verCtrl's own roles only) the role's env var, then the defaults file.
 */
export function resolveModel(
  ref: ModelRef | undefined,
  role: 'agent' | keyof typeof ROLE_MODEL_ENV,
  fallbackProvider: Provider = 'anthropic',
  env: NodeJS.ProcessEnv = process.env,
  app?: { model: string; base_url?: string },
): { provider: Provider; model: string; base_url?: string; params: Record<string, unknown> } {
  const provider = ref?.provider ?? fallbackProvider;
  const fromRef = ref?.name ?? (ref?.name_env ? env[ref.name_env] : undefined);
  const fromRole = role === 'agent' ? undefined : env[ROLE_MODEL_ENV[role]];
  // Other services have no model verCtrl could know: the app's own does the judging and plays the customers.
  const other = provider === 'openai-compatible' && fallbackProvider === provider && role !== 'agent';
  const url = ref?.base_url ?? (other ? app?.base_url : undefined);
  const fallback =
    role === 'agent'
      ? undefined
      : other
        ? app?.model
        : role === 'generated_twin'
          ? (DEFAULT_SIM_MODELS[provider] ?? DEFAULT_ROLE_MODELS[provider])
          : DEFAULT_ROLE_MODELS[provider];
  const model = fromRef ?? fromRole ?? fallback;
  if (!model) {
    const hint = ref?.name_env
      ? `set ${ref.name_env}`
      : 'set components.model.name or name_env in .verctrl/config.yaml';
    throw new Error(`no model id for the ${role} on provider ${provider}: ${hint}`);
  }
  return {
    provider,
    model,
    ...(url ? { base_url: url } : {}),
    params: ref?.params ?? {},
  };
}
