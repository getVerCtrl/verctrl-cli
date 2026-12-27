import {
  canonicalYaml,
  type Episode,
  type EpisodeTurn,
  hashValue,
  type Rule,
  type Scenario,
  sha256Hex,
} from '@verctrl/core';
import {
  BudgetExceededError,
  type CacheStore,
  type LlmClient,
  type LlmRequest,
  MissingCredentialsError,
  ReplayMissError,
  trackUsage,
} from '@verctrl/llm';
import { type VerifyOptions, verifyAll } from '@verctrl/rules';
import { Counterparty, EpisodeWorld, isMadeUp, type WorldOptions } from '@verctrl/world';
import type { AgentRuntime } from './runtime.js';

export interface EpisodeSpec {
  scenario: Scenario;
  agent: AgentRuntime;
  /** Snapshot (agent.lock hash) and world id this episode runs in. */
  snapshot: string;
  world: string;
  worldOptions: WorldOptions;
  run_index: number;
  seed: number;
  rules: Rule[];
  llm: LlmClient;
  counterpartyModel?: Pick<LlmRequest, 'provider' | 'model' | 'base_url'>;
  verify: VerifyOptions;
  max_turns: number;
  timeout_ms: number;
  /** What the agent's cached transcripts depend on, when that is more than the snapshot. Null: never cached. */
  version?: string | null;
  /** Transcripts are cached by everything that shapes them (see episodeKey) so baselines are paid once (SPEC 12). */
  episodeCache?: CacheStore;
}

export class BudgetStop extends Error {}

/** Hash of everything that shapes a transcript: agent, scenario, twins, simulators and run settings. */
export function episodeKey(
  s: Pick<
    EpisodeSpec,
    | 'snapshot'
    | 'version'
    | 'world'
    | 'worldOptions'
    | 'counterpartyModel'
    | 'max_turns'
    | 'seed'
    | 'run_index'
  > & { scenario: Scenario },
): string {
  const { twins, sandbox, generated_fallback, host, stateful, generatedModel, app, today, toolSchemas } =
    s.worldOptions;
  const inputs = {
    v: 2,
    snapshot: s.snapshot,
    version: s.version ?? null,
    world: s.world,
    scenario: hashValue(s.scenario),
    seed: s.seed,
    run: s.run_index,
    max_turns: s.max_turns,
    counterparty: s.counterpartyModel ?? null,
    twins,
    twin_code: host?.hash ?? null,
    stateful: [...(stateful ?? [])].sort(),
    sandbox,
    generated_fallback,
    generated: generatedModel ? { model: generatedModel, toolSchemas, app } : null,
    today: (isMadeUp(s.scenario) && today) || null,
  };
  return sha256Hex(canonicalYaml(JSON.parse(JSON.stringify(inputs))));
}

interface CachedTranscript {
  transcript: EpisodeTurn[];
  status: Episode['status'];
  stop_reason?: Episode['stop_reason'];
  error?: string;
}

export async function runEpisode(spec: EpisodeSpec): Promise<Episode> {
  const { value, usage } = await trackUsage(() => playEpisode(spec));
  return {
    ...value,
    model_calls: usage.calls,
    cached_calls: usage.cached_calls,
    cost_usd: usage.cost_usd,
  };
}

async function playEpisode(
  spec: EpisodeSpec,
): Promise<Omit<Episode, 'model_calls' | 'cached_calls' | 'cost_usd'>> {
  const key = episodeKey(spec);
  const id = `ep_${key.slice(0, 16)}`;

  const cache = spec.version === null ? undefined : spec.episodeCache;
  let rec: CachedTranscript | null = null;
  const hit = await cache?.get(key);
  if (hit) rec = JSON.parse(hit) as CachedTranscript;

  if (!rec) {
    rec = await withTimeout(simulate(spec, id), spec.timeout_ms).catch((e: unknown): CachedTranscript => {
      if (e instanceof BudgetExceededError) throw new BudgetStop(e.message);
      if (e instanceof TimeoutError) return { transcript: [], status: 'timeout', error: e.message };
      return { transcript: [], status: 'error', error: e instanceof Error ? e.message : String(e) };
    });
    // An unverified one may be answerable after a fix to the twins or a key: try it again next time.
    if (rec.status === 'complete') await cache?.set(key, JSON.stringify(rec));
  }

  let results: Episode['results'] = [];
  if (rec.status === 'complete') {
    try {
      // Every tool result of a made-up customer is generated: both versions get the same ones instead.
      results = await verifyAll(spec.rules, rec.transcript, {
        ...spec.verify,
        prove: !isMadeUp(spec.scenario),
      });
    } catch (e) {
      if (e instanceof BudgetExceededError) throw new BudgetStop(e.message);
      // A setup problem would hit every situation: stop. A failed judge call costs only this one.
      if (e instanceof MissingCredentialsError || e instanceof ReplayMissError) throw e;
      rec = {
        ...rec,
        status: 'error',
        error: `checking the rules failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  return {
    id,
    scenario_id: spec.scenario.id,
    snapshot: spec.snapshot,
    world: spec.world,
    run_index: spec.run_index,
    seed: spec.seed,
    transcript: rec.transcript,
    results,
    status: rec.status,
    ...(rec.error ? { error: rec.error } : {}),
    ...(rec.stop_reason ? { stop_reason: rec.stop_reason } : {}),
  };
}

async function simulate(spec: EpisodeSpec, id: string): Promise<CachedTranscript> {
  const sample = `${spec.snapshot}:${spec.world}:${spec.seed}:${spec.run_index}`;
  const world = new EpisodeWorld(spec.scenario, spec.worldOptions, {
    episode_id: id,
    seed: spec.seed,
    sample,
  });
  const cp = new Counterparty(spec.scenario, spec.llm, spec.counterpartyModel, sample);
  const agent = spec.agent.newEpisode(id, sample);
  const transcript: EpisodeTurn[] = [];
  let user = cp.first();
  try {
    for (let k = 0; k < spec.max_turns; k++) {
      transcript.push({ role: 'user', content: user.message, provenance: user.provenance });
      const out = await agent.turn(user.message, world);
      transcript.push(...out.turns);
      if (out.unverified) return { transcript, status: 'unverified', error: out.unverified };
      const reply = out.turns
        .filter((t) => t.role === 'assistant')
        .map((t) => t.content ?? '')
        .join('\n');
      user = await cp.next(k, reply, transcript);
      if (user.status === 'goal_reached')
        return { transcript, status: 'complete', stop_reason: 'goal_reached' };
      if (user.status === 'goal_impossible') {
        if (user.message)
          transcript.push({ role: 'user', content: user.message, provenance: user.provenance });
        return { transcript, status: 'complete', stop_reason: 'goal_impossible' };
      }
    }
    return { transcript, status: 'complete', stop_reason: 'max_turns' };
  } finally {
    agent.close?.();
  }
}

class TimeoutError extends Error {}
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, reject) => {
      t = setTimeout(() => reject(new TimeoutError(`episode timed out after ${Math.round(ms / 1000)}s`)), ms);
    }),
  ]);
}
