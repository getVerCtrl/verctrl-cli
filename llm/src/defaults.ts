import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * The ONE place model ids and prices live (SPEC section 0.2: never hardcode a model id elsewhere).
 * Config always wins: `name` or `name_env` in .verctrl/config.yaml, then the env vars below, then these defaults.
 * Prices are USD per million tokens: Anthropic first-party rates as of 2026-11, Google Gemini API rates
 * as of 2026-12 (docs/DECISIONS.md).
 */
import type { Provider } from '@verctrl/core';

/** Default model for verCtrl's own roles (judge, counterparty, generated twins), per provider. */
export const DEFAULT_ROLE_MODELS: Partial<Record<Provider, string>> = {
  anthropic: 'claude-opus-5-5',
  google: 'gemini-3.8-flash',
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
  'anthropic/claude-opus-5-5': { input: 4, output: 20 },
  'anthropic/claude-opus-5': { input: 5, output: 25 },
  'anthropic/claude-sonnet-5-5': { input: 2, output: 10 },
  'anthropic/claude-sonnet-5': { input: 2, output: 10 },
  'anthropic/claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'anthropic/claude-haiku-4-5': { input: 1, output: 5 },
  // Google list rates from 2027-01-01 (higher than the December 2026 promotional rate), so budgets err high.
  // Cached input is 10% of input (implicit caching, on by default from 4,096 input tokens).
  'google/gemini-3.8-flash': { input: 1.5, output: 7.5, cached: 0.15 },
  'google/gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cached: 0.03 },
  'google/gemini-3.1-pro-preview': { input: 2, output: 12 },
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

/** Hosts each provider talks to, for the run's default-deny network policy. */
export const PROVIDER_HOSTS: Record<Provider, string[]> = {
  anthropic: ['api.anthropic.com'],
  openai: ['api.openai.com'],
  google: ['generativelanguage.googleapis.com'],
  'openai-compatible': [],
  fixture: [],
};

/** Whether credentials for a provider look available, so a run can fail fast instead of per episode. */
export function hasCredentials(
  provider: Provider,
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME ?? '',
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
    default:
      return true;
  }
}
