import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * The ONE place model ids and prices live (SPEC section 0.2: never hardcode a model id elsewhere).
 * Config always wins: `name` or `name_env` in .verctrl/config.yaml, then the env vars below, then these defaults.
 * Prices are USD per million tokens: standard rates from each provider's own
 * price page, read 2026-12-27 (docs/DECISIONS.md D117).
 */
import type { Provider } from '@verctrl/core';
import { KEY_BY_HOST, keyNameFor, serviceAt } from './services.js';

/** Default model for verCtrl's own roles (judge, counterparty, generated twins), per provider. */
export const DEFAULT_ROLE_MODELS: Partial<Record<Provider, string>> = {
  anthropic: 'claude-opus-5-5',
  google: 'gemini-3.8-flash',
  openai: 'gpt-6.2-sol',
  fixture: 'fixture-sim',
};

/**
 * Default model for generated tools, per provider: the cheapest current model, since a generated tool
 * only answers one call. The simulated customer keeps DEFAULT_ROLE_MODELS: on the cheapest model,
 * conversations ran longer and the app under test cost more than was saved (docs/DECISIONS.md D99).
 */
export const DEFAULT_SIM_MODELS: Partial<Record<Provider, string>> = {
  anthropic: 'claude-haiku-5-5',
  google: 'gemini-3.5-flash-lite',
  openai: 'gpt-6-luna',
  fixture: 'fixture-sim',
};

/** Env vars that override the default role models. */
export const ROLE_MODEL_ENV = {
  judge: 'VERCTRL_JUDGE_MODEL',
  counterparty: 'VERCTRL_SIM_MODEL',
  generated_twin: 'VERCTRL_SIM_MODEL',
} as const;

export interface Price {
  input: number;
  output: number;
  /** Input tokens the provider served from its cache (Gemini implicit caching); defaults to input. */
  cached?: number;
}

export const PRICES: Record<string, Price> = {
  'anthropic/claude-fable-5-2': { input: 8, output: 40 },
  'anthropic/claude-fable-5-1': { input: 10, output: 50 },
  'anthropic/claude-fable-5': { input: 10, output: 50 },
  'anthropic/claude-opus-5-6': { input: 4, output: 20 },
  'anthropic/claude-opus-5-5': { input: 4, output: 20 },
  'anthropic/claude-opus-5': { input: 5, output: 25 },
  'anthropic/claude-opus-4-8': { input: 5, output: 25 },
  'anthropic/claude-opus-4-7': { input: 5, output: 25 },
  'anthropic/claude-opus-4-6': { input: 5, output: 25 },
  'anthropic/claude-sonnet-5-6': { input: 2, output: 10 },
  'anthropic/claude-sonnet-5-5': { input: 2, output: 10 },
  'anthropic/claude-sonnet-5': { input: 2, output: 10 },
  'anthropic/claude-sonnet-4-6': { input: 3, output: 15 },
  // The rate for long prompts (over 100K tokens) is five times this; verCtrl's own prompts are far shorter.
  'anthropic/claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'anthropic/claude-haiku-4-5': { input: 1, output: 5 },
  'openai/gpt-6.3-astra': { input: 8, output: 40, cached: 0.4 },
  'openai/gpt-6.2-astra': { input: 8, output: 40, cached: 0.4 },
  'openai/gpt-6-astra': { input: 10, output: 50, cached: 1 },
  'openai/gpt-6.2-sol': { input: 2, output: 10, cached: 0.1 },
  'openai/gpt-6.1-sol': { input: 2, output: 10, cached: 0.1 },
  'openai/gpt-6-sol': { input: 2, output: 10, cached: 0.2 },
  'openai/gpt-6.1-terra': { input: 1, output: 5, cached: 0.05 },
  'openai/gpt-6-luna': { input: 0.1, output: 0.5, cached: 0.01 },
  'openai/gpt-5.6-sol': { input: 5, output: 30, cached: 0.5 },
  'openai/gpt-5.6-terra': { input: 2, output: 12, cached: 0.2 },
  'openai/gpt-5.6-luna': { input: 0.2, output: 1.2, cached: 0.02 },
  'openai/gpt-5.5': { input: 5, output: 30, cached: 0.5 },
  'openai/gpt-5.5-pro': { input: 30, output: 180 },
  'openai/gpt-5.4': { input: 2.5, output: 15, cached: 0.25 },
  'openai/gpt-5.4-pro': { input: 30, output: 180 },
  'openai/gpt-5.4-mini': { input: 0.75, output: 4.5, cached: 0.075 },
  'openai/gpt-5.4-nano': { input: 0.2, output: 1.25, cached: 0.02 },
  'openai/gpt-5.2': { input: 1.75, output: 14, cached: 0.175 },
  'openai/gpt-5.2-pro': { input: 21, output: 168 },
  'openai/gpt-5.1': { input: 1.25, output: 10, cached: 0.125 },
  'openai/gpt-4.1': { input: 2, output: 8, cached: 0.5 },
  'openai/gpt-4.1-mini': { input: 0.4, output: 1.6, cached: 0.1 },
  'openai/gpt-4o': { input: 2.5, output: 10, cached: 1.25 },
  'openai/gpt-4o-mini': { input: 0.15, output: 0.6, cached: 0.075 },
  // Google list rates from 2027-01-01 (higher than the December 2026 promotional rate), so budgets err high.
  // Cached input is 10% of input (implicit caching, on by default from 4,096 input tokens).
  'google/gemini-3.8-flash': { input: 1.5, output: 7.5, cached: 0.15 },
  'google/gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cached: 0.03 },
  'google/gemini-4-carbon': { input: 4, output: 20, cached: 0.2 },
  'google/gemini-4-neon': { input: 3, output: 15, cached: 0.15 },
  'google/gemini-4-hydrogen': { input: 1.5, output: 7.5, cached: 0.075 },
  'google/gemini-helium': { input: 1.5, output: 7.5, cached: 0.075 },
  'google/gemini-3.6-flash': { input: 1.5, output: 7.5, cached: 0.15 },
  // The rate for prompts over 200K tokens is higher; verCtrl's own prompts are far shorter.
  'google/gemini-3.1-pro-preview': { input: 2, output: 12, cached: 0.2 },
  'google/gemini-3.1-flash-lite': { input: 0.25, output: 1.5, cached: 0.025 },
  'google/gemini-3-flash-preview': { input: 0.5, output: 3, cached: 0.05 },
  'google/gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cached: 0.01 },
  // The simulated models used by the demo fixture. Priced so budget logic is exercised; nobody is billed.
  'fixture/model-a': { input: 1, output: 5 },
  'fixture/model-b': { input: 1, output: 5 },
  'fixture/fixture-sim': { input: 0.1, output: 0.5 },
};

/** Extra prices from VERCTRL_PRICES (JSON: {"openai/my-model": {"input": 1, "output": 2}}). */
export function priceFor(
  provider: Provider,
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): Price | null {
  const key = `${provider}/${model}`;
  if (env.VERCTRL_PRICES) {
    try {
      const extra = JSON.parse(env.VERCTRL_PRICES) as Record<string, Price>;
      if (extra[key]) return extra[key];
    } catch {
      // ignore malformed overrides; the call is reported as unpriced
    }
  }
  return PRICES[key] ?? null;
}

/** The model's line, without version numbers: claude-sonnet-5-5 and claude-sonnet-6 are one line. */
const line = (model: string) =>
  model
    .toLowerCase()
    .replace(/[-@](\d{8}|\d{4}-\d{2}-\d{2})$/, '')
    .replace(/\d[\d.-]*/g, '#');

/**
 * A price for a model that is not in the list yet, so the budget still stops a run: the highest known one of
 * the same line, else of the same provider. For another company's model at a well-known service, what its dearest ones
 * cost. Null when nothing comparable is known.
 */
export function assumedPrice(provider: Provider, model: string, baseUrl?: string): Price | null {
  // A model on this machine is not billed.
  if (baseUrl && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)([:/]|$)/.test(baseUrl))
    return { input: 0, output: 0 };
  if (provider === 'fixture') return null;
  // OpenRouter and gateways: 'anthropic/claude-…' is that provider's model.
  const vendor = /^(anthropic|openai|google)\/(.+)$/.exec(model);
  if (provider === 'openai-compatible')
    return vendor
      ? (PRICES[model.replace(/(\d)\.(\d)/g, vendor[1] === 'anthropic' ? '$1-$2' : '$1.$2')] ??
          assumedPrice(vendor[1] as Provider, vendor[2] as string))
      : serviceAt(baseUrl)
        ? { input: 3, output: 15 }
        : null;
  const known = Object.entries(PRICES).filter(([k]) => k.startsWith(`${provider}/`));
  const same = known.filter(([k]) => line(k.slice(provider.length + 1)) === line(model));
  const from = same.length ? same : known;
  if (!from.length) return null;
  return {
    input: Math.max(...from.map(([, p]) => p.input)),
    output: Math.max(...from.map(([, p]) => p.output)),
  };
}

/** Hosts each provider talks to, for the run's default-deny network policy. */
export const PROVIDER_HOSTS: Record<Provider, string[]> = {
  anthropic: ['api.anthropic.com'],
  openai: ['api.openai.com'],
  google: ['generativelanguage.googleapis.com'],
  'openai-compatible': [],
  fixture: [],
};

const known = new Set([...Object.values(PROVIDER_HOSTS).flat(), ...Object.keys(KEY_BY_HOST)]);

/**
 * Whether a model address may get a key and the chats without asking. It can come from a project's files, and a
 * project may be somebody else's: well-known services and this machine, or what VERCTRL_ALLOW_HOST in the shell names.
 */
export function hostAllowed(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!URL.canParse(url)) return false;
  const host = new URL(url).hostname;
  if (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|.*\.localhost)$/.test(host)) return true;
  const allowed = (env.VERCTRL_ALLOW_HOST ?? '').split(',').map((h) => h.trim());
  return known.has(host) || allowed.includes(host);
}
export const hostHelp = (url: string) => {
  const host = URL.canParse(url) ? new URL(url).hostname : url;
  return `this project sends its chats, and your model key, to ${host}. If that is right, allow it in your shell: export VERCTRL_ALLOW_HOST=${host}`;
};

/** Whether credentials for a provider look available, so a run can fail fast instead of per episode. */
export function hasCredentials(
  provider: Provider,
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME ?? '',
  baseUrl?: string,
): boolean {
  switch (provider) {
    case 'anthropic':
      if (
        env.ANTHROPIC_API_KEY ||
        env.ANTHROPIC_AUTH_TOKEN ||
        env.ANTHROPIC_PROFILE ||
        env.ANTHROPIC_FEDERATION_RULE_ID
      )
        return true;
      try {
        // `ant auth login` stores a profile here; the SDK reads it.
        return require('node:fs').existsSync(`${home}/.config/anthropic/credentials/default.json`);
      } catch {
        return false;
      }
    case 'openai':
      return !!env.OPENAI_API_KEY;
    case 'google':
      return !!(env.GOOGLE_API_KEY || env.GEMINI_API_KEY);
    case 'openai-compatible': {
      // A server of your own may need none.
      const name = keyNameFor(baseUrl);
      return !name || !!env[name];
    }
    default:
      return true;
  }
}
