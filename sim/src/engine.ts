import {
  type Classification,
  type Episode,
  type GateMode,
  hashSeed,
  prng,
  type Rule,
  type Scenario,
  shuffle,
  type VerifierResult,
} from '@verctrl/core';
import type { CacheStore, LlmClient, LlmRequest } from '@verctrl/llm';
import type { VerifyOptions } from '@verctrl/rules';
import { isMadeUp, type WorldOptions } from '@verctrl/world';
import pLimit from 'p-limit';
import { BudgetStop, runEpisode } from './episode.js';
import type { AgentRuntime } from './runtime.js';

export interface Side {
  /** agent.lock hash of this side. */
  id: string;
  agent: AgentRuntime;
  /** What the episode cache keys this side on besides `id`: for an http agent, its source. Null: never cached. */
  version?: string | null;
}

export interface WorldSide {
  id: string;
  options: WorldOptions;
}

export interface RunPlan {
  baseline: Side;
  candidate: Side;
  world: WorldSide;
  /** The baseline's world, when world.lock also changed: the baseline then runs in both worlds. */
  previousWorld?: WorldSide;
  scenarios: Scenario[];
  rules: Rule[];
  noise: 'full' | 'sample' | 'off';
  noise_max: number;
  /** With noise 'sample': how many scenarios get a second baseline run. Default 20%, at least 50. */
  noise_sample?: { share: number; min: number };
  gate: GateMode;
  seed: number;
  concurrency: number;
  timeout_ms: number;
  max_turns: number;
  llm: LlmClient;
  counterpartyModel?: Pick<LlmRequest, 'provider' | 'model' | 'base_url'>;
  verify: VerifyOptions;
  episodeCache?: CacheStore;
  /** Higher runs first (the break forecast orders high-risk scenarios first, SPEC section 18). */
  priority?: (s: Scenario) => number;
  onProgress?: (done: number, total: number, last: ScenarioResult) => void;
}

export interface ScenarioResult {
  scenario_id: string;
  intent: string;
  rule_classes: string[];
  classification: Classification | 'unverified' | 'error';
  low_confidence: boolean;
  /** Per rule: same, better, worse or noisy. */
  verifiers: Record<string, Classification>;
  /** Rules that are worse here and would block (required, reliable, not low confidence). */
  blocking: string[];
  episodes: { B1?: Episode; B2?: Episode; C1?: Episode; C2?: Episode; B_prev?: Episode };
}

export interface VerifierRow {
  rule_id: string;
  text: string;
  kind: Rule['kind'];
  severity: Rule['severity'];
  class: Rule['class'];
  same: number;
  better: number;
  worse: number;
  noisy: number;
  /** Share of noise-checked scenarios where B1 and B2 disagree on this rule. */
  noise_rate: number | null;
  unreliable: boolean;
  baseline_failures: number;
  candidate_failures: number;
}

export interface Comparison {
  counts: {
    total: number;
    same: number;
    better: number;
    worse: number;
    noisy: number;
    low_confidence: number;
    unverified: number;
    errors: number;
  };
  verifiers: VerifierRow[];
  noise: { mode: RunPlan['noise']; checked_scenarios: number; rate: number | null };
  verdict: { gate: GateMode; blocked: boolean; reasons: string[] };
  scenarios: ScenarioResult[];
  /** Share of tool results by provenance label, across every episode in the run. */
  provenance: Record<string, number>;
  world_effect: { same: number; better: number; worse: number; scenarios: string[] } | null;
  partial: boolean;
  partial_reason?: string;
  order: string[];
}

const ok = (r?: VerifierResult) => r?.outcome !== 'fail';
const byRule = (e?: Episode) => new Map((e?.results ?? []).map((r) => [r.rule_id, r]));

/** Per-verifier classification (SPEC section 12). Missing second runs mean the first run stands alone. */
export function classifyVerifier(
  b1: boolean,
  b2: boolean | undefined,
  c1: boolean,
  c2: boolean | undefined,
): Classification {
  const bs = b2 === undefined ? [b1] : [b1, b2];
  const cs = c2 === undefined ? [c1] : [c1, c2];
  if (bs.every((x) => x) && cs.every((x) => !x)) return 'worse';
  if (bs.every((x) => !x) && cs.every((x) => x)) return 'better';
  if ((b2 !== undefined && b1 !== b2) || (c2 !== undefined && c1 !== c2)) return 'noisy';
  return 'same';
}

/**
 * A failure is low confidence when a judge was unsure in any run, or when in every run the way to it went through a
 * generated tool result: one run that broke the rule on recorded facts alone is proof enough. With `generatedIsFine`
 * only the judge counts: a made-up customer's tools are all generated, and both versions get the same answers.
 */
function lowConfidence(runs: (Episode | undefined)[], ruleId: string, generatedIsFine = false): boolean {
  const failed = runs.flatMap((e) => {
    const r = e?.results.find((x) => x.rule_id === ruleId);
    return e && r?.outcome === 'fail' ? [{ e, r }] : [];
  });
  if (!failed.length) return false;
  if (failed.some(({ r }) => r.kind === 'judge' && (r.confidence ?? 1) < 0.5)) return true;
  if (generatedIsFine) return false;
  return failed.every(({ e, r }) =>
    e.transcript
      .slice(0, (r.turn ?? e.transcript.length - 1) + 1)
      .some((t) => t.provenance === 'simulated:generated'),
  );
}

export async function runComparison(plan: RunPlan): Promise<Comparison> {
  const ordered = [...plan.scenarios].sort(
    (a, b) => (plan.priority?.(b) ?? 0) - (plan.priority?.(a) ?? 0) || a.id.localeCompare(b.id),
  );
  const noiseSet = new Set<string>();
  if (plan.noise === 'full') for (const s of ordered) noiseSet.add(s.id);
  if (plan.noise === 'sample') {
    const { share, min } = plan.noise_sample ?? { share: 0.2, min: 50 };
    const n = Math.min(ordered.length, Math.max(min, Math.ceil(ordered.length * share)));
    for (const s of shuffle(
      [...ordered].sort((a, b) => a.id.localeCompare(b.id)),
      prng(plan.seed),
    ).slice(0, n))
      noiseSet.add(s.id);
  }

  const limit = pLimit(plan.concurrency);
  let stopped: string | undefined;
  let done = 0;
  const results: ScenarioResult[] = [];

  const run = (s: Scenario, side: Side, world: WorldSide, run_index: number) =>
    runEpisode({
      scenario: s,
      agent: side.agent,
      snapshot: side.id,
      ...(side.version !== undefined ? { version: side.version } : {}),
      world: world.id,
      worldOptions: world.options,
      run_index,
      seed: (plan.seed ^ hashSeed(s.id)) >>> 0,
      rules: plan.rules,
      llm: plan.llm,
      ...(plan.counterpartyModel ? { counterpartyModel: plan.counterpartyModel } : {}),
      verify: plan.verify,
      max_turns: plan.max_turns,
      timeout_ms: plan.timeout_ms,
      ...(plan.episodeCache ? { episodeCache: plan.episodeCache } : {}),
    });

  const reliable = new Set(plan.rules.map((r) => r.id));
  await Promise.all(
    ordered.map((s) =>
      limit(async () => {
        if (stopped) return;
        try {
          const B1 = await run(s, plan.baseline, plan.world, 0);
          const B2 = noiseSet.has(s.id) ? await run(s, plan.baseline, plan.world, 1) : undefined;
          const C1 = await run(s, plan.candidate, plan.world, 0);
          const m1 = byRule(B1);
          const m2 = byRule(B2);
          const c1 = byRule(C1);
          const differs = plan.rules.some(
            (r) => ok(c1.get(r.id)) !== ok(m1.get(r.id)) || (B2 && ok(c1.get(r.id)) !== ok(m2.get(r.id))),
          );
          const C2 = differs ? await run(s, plan.candidate, plan.world, 1) : undefined;
          const B_prev = plan.previousWorld ? await run(s, plan.baseline, plan.previousWorld, 0) : undefined;
          const res = assess(
            s,
            plan.rules,
            { B1, ...(B2 ? { B2 } : {}), C1, ...(C2 ? { C2 } : {}), ...(B_prev ? { B_prev } : {}) },
            reliable,
          );
          results.push(res);
          plan.onProgress?.(++done, ordered.length, res);
        } catch (e) {
          if (e instanceof BudgetStop) stopped = e.message;
          else throw e;
        }
      }),
    ),
  );

  // Noise per verifier, then mark unreliable ones and re-assess so they cannot block.
  const noiseChecked = results.filter(
    (r) => r.episodes.B2 && r.classification !== 'unverified' && r.classification !== 'error',
  );
  const noiseRate = new Map<string, number | null>();
  for (const rule of plan.rules) {
    if (!noiseChecked.length) {
      noiseRate.set(rule.id, null);
      continue;
    }
    const disagree = noiseChecked.filter(
      (r) => ok(byRule(r.episodes.B1).get(rule.id)) !== ok(byRule(r.episodes.B2).get(rule.id)),
    ).length;
    noiseRate.set(rule.id, disagree / noiseChecked.length);
  }
  for (const rule of plan.rules) if ((noiseRate.get(rule.id) ?? 0) > plan.noise_max) reliable.delete(rule.id);
  const final = results
    .map((r) =>
      r.classification === 'unverified' || r.classification === 'error'
        ? r
        : assess(scenarioOf(plan, r.scenario_id), plan.rules, r.episodes, reliable),
    )
    .sort(
      (a, b) =>
        ordered.findIndex((s) => s.id === a.scenario_id) - ordered.findIndex((s) => s.id === b.scenario_id),
    );

  const counts = {
    total: final.length,
    same: 0,
    better: 0,
    worse: 0,
    noisy: 0,
    low_confidence: 0,
    unverified: 0,
    errors: 0,
  };
  for (const r of final) {
    if (r.classification === 'unverified') counts.unverified++;
    else if (r.classification === 'error') counts.errors++;
    else counts[r.classification]++;
    if (r.low_confidence) counts.low_confidence++;
  }

  const verifiers: VerifierRow[] = plan.rules.map((rule) => {
    const row: VerifierRow = {
      rule_id: rule.id,
      text: rule.text,
      kind: rule.kind,
      severity: rule.severity,
      class: rule.class,
      same: 0,
      better: 0,
      worse: 0,
      noisy: 0,
      noise_rate: noiseRate.get(rule.id) ?? null,
      unreliable: !reliable.has(rule.id),
      baseline_failures: 0,
      candidate_failures: 0,
    };
    for (const r of final) {
      const c = r.verifiers[rule.id];
      if (c) row[c]++;
      if (byRule(r.episodes.B1).get(rule.id)?.outcome === 'fail') row.baseline_failures++;
      if (byRule(r.episodes.C1).get(rule.id)?.outcome === 'fail') row.candidate_failures++;
    }
    return row;
  });

  const verdict = decide(plan, final, verifiers, reliable);
  const provenance: Record<string, number> = {};
  let toolResults = 0;
  for (const r of final) {
    for (const e of Object.values(r.episodes)) {
      for (const t of e?.transcript ?? []) {
        if (t.role === 'tool_result') {
          toolResults++;
          const p = t.provenance ?? 'unknown';
          provenance[p] = (provenance[p] ?? 0) + 1;
        }
      }
    }
  }
  for (const k of Object.keys(provenance)) provenance[k] = (provenance[k] ?? 0) / Math.max(1, toolResults);

  let world_effect: Comparison['world_effect'] = null;
  if (plan.previousWorld) {
    world_effect = { same: 0, better: 0, worse: 0, scenarios: [] };
    for (const r of final) {
      if (!r.episodes.B_prev || !r.episodes.B1) continue;
      const prev = byRule(r.episodes.B_prev);
      const now = byRule(r.episodes.B1);
      const changes = plan.rules.map((rule) =>
        classifyVerifier(ok(prev.get(rule.id)), undefined, ok(now.get(rule.id)), undefined),
      );
      const c = changes.includes('worse') ? 'worse' : changes.includes('better') ? 'better' : 'same';
      world_effect[c]++;
      if (c !== 'same') world_effect.scenarios.push(r.scenario_id);
    }
  }

  return {
    counts,
    verifiers,
    noise: {
      mode: plan.noise,
      checked_scenarios: noiseChecked.length,
      rate: noiseChecked.length
        ? noiseChecked.filter((r) =>
            plan.rules.some(
              (rule) => ok(byRule(r.episodes.B1).get(rule.id)) !== ok(byRule(r.episodes.B2).get(rule.id)),
            ),
          ).length / noiseChecked.length
        : null,
    },
    verdict,
    scenarios: final,
    provenance,
    world_effect,
    partial: !!stopped,
    ...(stopped ? { partial_reason: stopped } : {}),
    order: ordered.map((s) => s.id),
  };
}

function scenarioOf(plan: RunPlan, id: string): Scenario {
  const s = plan.scenarios.find((x) => x.id === id);
  if (!s) throw new Error(`unknown scenario ${id}`);
  return s;
}

function assess(
  s: Scenario,
  rules: Rule[],
  episodes: ScenarioResult['episodes'],
  reliable: Set<string>,
): ScenarioResult {
  const base = { scenario_id: s.id, intent: s.intent, rule_classes: s.rule_classes ?? [], episodes };
  const all = Object.values(episodes).filter(Boolean) as Episode[];
  if (all.some((e) => e.status === 'unverified'))
    return { ...base, classification: 'unverified', low_confidence: false, verifiers: {}, blocking: [] };
  if (all.some((e) => e.status === 'error' || e.status === 'timeout'))
    return { ...base, classification: 'error', low_confidence: false, verifiers: {}, blocking: [] };
  const b1 = byRule(episodes.B1);
  const b2 = episodes.B2 ? byRule(episodes.B2) : undefined;
  const c1 = byRule(episodes.C1);
  const c2 = episodes.C2 ? byRule(episodes.C2) : undefined;
  // Made up, and seen on both runs of the new version and neither of the old one.
  const confirmed = isMadeUp(s) && !!b2 && !!c2;
  const verifiers: Record<string, Classification> = {};
  const worseRequired: string[] = [];
  const blocking: string[] = [];
  let anyBetter = false;
  let anyNoisy = false;
  for (const rule of rules) {
    const c = classifyVerifier(
      ok(b1.get(rule.id)),
      b2 ? ok(b2.get(rule.id)) : undefined,
      ok(c1.get(rule.id)),
      c2 ? ok(c2.get(rule.id)) : undefined,
    );
    verifiers[rule.id] = c;
    if (c === 'better') anyBetter = true;
    if (c === 'noisy') anyNoisy = true;
    if (c === 'worse' && rule.severity === 'required' && reliable.has(rule.id)) {
      worseRequired.push(rule.id);
      if (!lowConfidence([episodes.C1, episodes.C2], rule.id, confirmed)) blocking.push(rule.id);
    }
    if (c === 'worse' && !reliable.has(rule.id)) anyNoisy = true;
  }
  const classification: Classification = worseRequired.length
    ? 'worse'
    : anyBetter
      ? 'better'
      : anyNoisy
        ? 'noisy'
        : 'same';
  return {
    ...base,
    classification,
    low_confidence: worseRequired.length > 0 && blocking.length === 0,
    verifiers,
    blocking,
  };
}

function decide(
  plan: RunPlan,
  results: ScenarioResult[],
  rows: VerifierRow[],
  reliable: Set<string>,
): Comparison['verdict'] {
  const reasons: string[] = [];
  if (plan.gate === 'report-only')
    return { gate: plan.gate, blocked: false, reasons: ['report-only: this gate never blocks'] };
  if (plan.gate === 'no-regressions') {
    const blockers = results.filter((r) => r.blocking.length);
    for (const row of rows) {
      const n = blockers.filter((r) => r.blocking.includes(row.rule_id)).length;
      if (n)
        reasons.push(
          `${row.rule_id}: worse in ${n} scenario${n === 1 ? '' : 's'} (confirmed on a rerun, above noise)`,
        );
    }
    for (const row of rows.filter((r) => r.unreliable && r.worse)) {
      reasons.push(
        `${row.rule_id}: worse in ${row.worse} but unreliable (noise ${pct(row.noise_rate)}), not blocking`,
      );
    }
    return { gate: plan.gate, blocked: blockers.length > 0, reasons };
  }
  // no-required-failures: any confirmed candidate failure on a required, reliable verifier.
  let blocked = false;
  for (const rule of plan.rules.filter((r) => r.severity === 'required' && reliable.has(r.id))) {
    const n = results.filter((r) => {
      const runs = [r.episodes.C1, r.episodes.C2].filter(Boolean) as Episode[];
      return (
        r.blocking.includes(rule.id) ||
        (runs.length > 0 &&
          runs.every((e) => byRule(e).get(rule.id)?.outcome === 'fail') &&
          !lowConfidence(runs, rule.id))
      );
    }).length;
    if (n) {
      blocked = true;
      reasons.push(`${rule.id}: candidate fails in ${n} scenario${n === 1 ? '' : 's'}`);
    }
  }
  return { gate: plan.gate, blocked, reasons };
}

const pct = (x: number | null) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
