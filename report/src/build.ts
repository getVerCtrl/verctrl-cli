import type { ChangeType, DiffEntry, Episode, EpisodeTurn } from '@verctrl/core';
import type { LlmStats } from '@verctrl/llm';
import type { Comparison, ScenarioResult } from '@verctrl/sim';
import type { Report, ReportEpisode } from './schema.js';

export interface BuildInput {
  run_id: string;
  version: string;
  agent: string;
  baseline: Report['baseline'];
  candidate: Report['candidate'];
  world: Report['world'];
  previous_world?: Report['previous_world'];
  diff: DiffEntry[];
  change_types: ChangeType[];
  simulated_models: boolean;
  situations?: 'recorded' | 'made_up';
  settings: Report['settings'];
  comparison: Comparison;
  stats: LlmStats;
  forecast?: Report['forecast'];
  suggested_fixes?: Report['suggested_fixes'];
  limitations?: string[];
  now?: Date;
}

function toolLine(t: EpisodeTurn, next?: EpisodeTurn): string {
  const args = JSON.stringify(t.tool?.args ?? {});
  const res =
    next?.role === 'tool_result' ? ` -> ${short(JSON.stringify(next.tool?.result ?? null), 80)}` : '';
  const prov = next?.provenance ? `  [${next.provenance}]` : '';
  return `${t.tool?.name}(${short(args, 60)})${res}${prov}`;
}
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function toolSequence(e?: Episode): string[] {
  const t = e?.transcript ?? [];
  return t.flatMap((x, i) =>
    x.role === 'tool_call'
      ? [
          toolLine(
            x,
            t.slice(i + 1).find((y) => y.role === 'tool_result' && y.tool?.call_id === x.tool?.call_id),
          ),
        ]
      : [],
  );
}

/** One plain paragraph from the verifier evidence and the tool-call difference. No model involved. */
function whatHappened(
  r: ScenarioResult,
  rules: Map<string, string>,
  broken: string[],
  fixed: string[],
): string {
  const parts: string[] = [];
  const C = r.episodes.C1;
  const B = r.episodes.B1;
  for (const id of broken) {
    const ev = C?.results.find((x) => x.rule_id === id)?.evidence;
    parts.push(`After the change, the assistant broke "${rules.get(id) ?? id}"${ev ? `: ${ev}` : ''}.`);
  }
  for (const id of fixed) {
    const ev = B?.results.find((x) => x.rule_id === id)?.evidence;
    parts.push(
      `Before the change it broke "${rules.get(id) ?? id}"${ev ? ` (${ev})` : ''}; after the change it followed it.`,
    );
  }
  const before = new Set(toolSequence(B).map((l) => l.split('(')[0]));
  const after = new Set(toolSequence(C).map((l) => l.split('(')[0]));
  const added = [...after].filter((x) => !before.has(x));
  const dropped = [...before].filter((x) => !after.has(x));
  if (added.length) parts.push(`It now calls ${added.join(', ')}, which it did not call before.`);
  if (dropped.length) parts.push(`It no longer calls ${dropped.join(', ')}.`);
  if (r.episodes.C2) parts.push('The result repeated on a second run of the new version.');
  if (r.low_confidence)
    parts.push(
      'Low confidence: the path to the failure used a generated tool result, or the judge was unsure, so this does not block on its own.',
    );
  return parts.join(' ');
}

function failTurn(e: Episode | undefined, broken: string[]): number | null {
  const turns = (e?.results ?? [])
    .filter((x) => broken.includes(x.rule_id) && x.turn !== undefined)
    .map((x) => x.turn as number);
  return turns.length ? Math.min(...turns) : null;
}

const view = (t: EpisodeTurn[] = []) =>
  t.map((x) => ({
    role: x.role,
    ...(x.content !== undefined ? { content: x.content } : {}),
    ...(x.tool ? { tool: x.tool } : {}),
    ...(x.provenance ? { provenance: x.provenance } : {}),
  }));

export function buildReport(input: BuildInput): Report {
  const c = input.comparison;
  const ruleText = new Map(c.verifiers.map((v) => [v.rule_id, v.text]));
  const order = new Map(c.verifiers.map((v, i) => [v.rule_id, i]));
  const episodes: ReportEpisode[] = c.scenarios
    .filter(
      (r): r is ScenarioResult & { classification: 'worse' | 'better' } =>
        r.classification === 'worse' || r.classification === 'better',
    )
    .map((r) => {
      const broken = Object.entries(r.verifiers)
        .filter(([, v]) => v === 'worse')
        .map(([k]) => k);
      const fixed = Object.entries(r.verifiers)
        .filter(([, v]) => v === 'better')
        .map(([k]) => k);
      const evidence: Record<string, string> = {};
      for (const id of [...broken, ...fixed]) {
        const ev = (broken.includes(id) ? r.episodes.C1 : r.episodes.B1)?.results.find(
          (x) => x.rule_id === id,
        )?.evidence;
        if (ev) evidence[id] = ev;
      }
      return {
        scenario_id: r.scenario_id,
        intent: r.intent,
        classification: r.classification,
        low_confidence: r.low_confidence,
        rules_broken: broken,
        rules_fixed: fixed,
        evidence,
        what_happened: whatHappened(r, ruleText, broken, fixed),
        fail_turn: failTurn(r.episodes.C1, broken),
        before: view(r.episodes.B1?.transcript),
        after: view(r.episodes.C1?.transcript),
        tool_diff: { before: toolSequence(r.episodes.B1), after: toolSequence(r.episodes.C1) },
      };
    })
    .sort((a, b) => {
      if (a.classification !== b.classification) return a.classification === 'worse' ? -1 : 1;
      if (a.low_confidence !== b.low_confidence) return Number(a.low_confidence) - Number(b.low_confidence);
      // Then in the order the rules are listed, so the first rule's breaks come first.
      const rank = (e: ReportEpisode) =>
        Math.min(...[...e.rules_broken, ...e.rules_fixed].map((id) => order.get(id) ?? 99));
      return rank(a) - rank(b);
    });

  return {
    version: 1,
    generated_at: (input.now ?? new Date()).toISOString(),
    generator: { name: 'verctrl', version: input.version },
    run_id: input.run_id,
    agent: input.agent,
    baseline: input.baseline,
    candidate: input.candidate,
    world: input.world,
    previous_world: input.previous_world ?? null,
    diff: input.diff,
    change_types: input.change_types as unknown as Record<string, unknown>[],
    simulated_models: input.simulated_models,
    situations: input.situations ?? 'recorded',
    settings: input.settings,
    counts: c.counts,
    noise: c.noise,
    verifiers: c.verifiers,
    provenance: c.provenance,
    world_effect: c.world_effect,
    verdict: c.verdict,
    partial: c.partial,
    ...(c.partial_reason ? { partial_reason: c.partial_reason } : {}),
    limitations: input.limitations ?? [],
    episodes,
    forecast: input.forecast ?? null,
    suggested_fixes: input.suggested_fixes ?? [],
    cost: {
      usd: input.stats.cost_usd,
      model_calls: input.stats.calls,
      cached_calls: input.stats.cached_calls,
      unpriced_calls: input.stats.unpriced_calls,
      by_purpose: input.stats.by_purpose,
    },
  };
}

/** Every situation errored or could not be checked: neither version was compared on anything. */
export const nothingCompared = (r: Pick<Report, 'counts'>) =>
  r.counts.total === r.counts.errors + r.counts.unverified;
