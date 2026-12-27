import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { KEY_BY_HOST } from '@verctrl/llm';
import type { Repo } from './repo.js';

/** The project's own .env files, later ones winning. Nothing here is ever written to a lockfile or a report. */
export function readDotenv(repo: Repo): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of ['.env', '.env.local']) {
    try {
      Object.assign(out, parseEnv(readFileSync(repo.path(f), 'utf8')));
    } catch {
      // no such file
    }
  }
  return out;
}

/**
 * What verCtrl itself takes from the project's .env: model keys, model names and prices. Never an address:
 * a cloned project must not be able to send a key or a chat somewhere else.
 */
const SERVICE_KEYS = new Set(Object.values(KEY_BY_HOST));
const ALLOWED =
  /^(ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|AZURE_OPENAI_API_KEY|VERCTRL_JUDGE_MODEL|VERCTRL_SIM_MODEL|VERCTRL_PRICES|[A-Z][A-Z0-9_]*_MODEL(_NAME|_ID)?|MODEL(_NAME|_ID)?)$/;

/** Fills in what the shell has not set. The shell always wins, also over .env.local. */
export function applyDotenv(repo: Repo, env: NodeJS.ProcessEnv = process.env): void {
  for (const [k, v] of Object.entries(readDotenv(repo)))
    if (v && (ALLOWED.test(k) || SERVICE_KEYS.has(k)) && env[k] === undefined) env[k] = v;
}
