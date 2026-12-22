import type { EpisodeTurn, Rule, VerifierResult } from '@verctrl/core';
import type { LlmClient, LlmRequest } from '@verctrl/llm';
import { judgeEpisode, judgeEpisodeRules } from './judge.js';
import { Compiled, type EvalContext, evaluateDeterministic } from './templates.js';

export * from './classify.js';
export * from './compile.js';
export * from './episode.js';
export * from './judge.js';
export * from './library.js';
export * from './templates.js';

export interface VerifyOptions extends EvalContext {
  llm?: { client: LlmClient; model: Pick<LlmRequest, 'provider' | 'model' | 'base_url'> };
}

/** Scores one episode against one rule. */
export async function verify(
  rule: Rule,
  transcript: EpisodeTurn[],
  opts: VerifyOptions = {},
): Promise<VerifierResult> {
  const c = Compiled.parse(rule.compiled);
  if (c.template !== 'judge') return evaluateDeterministic(rule.id, c, transcript, opts);
  if (!opts.llm) {
    return {
      rule_id: rule.id,
      outcome: 'not_applicable',
      kind: 'judge',
      evidence: 'no judge model configured',
      confidence: 0,
    };
  }
  return judgeEpisode(
    rule.id,
    { text: rule.text, rubric: c.rubric, examples: c.examples },
    transcript,
    opts.llm,
  );
}

export async function verifyAll(
  rules: Rule[],
  transcript: EpisodeTurn[],
  opts: VerifyOptions = {},
): Promise<VerifierResult[]> {
  // Judge rules are scored together in one call per episode; the rest run on their own.
  const judged = opts.llm
    ? rules.flatMap((r) => {
        const c = Compiled.safeParse(r.compiled);
        return c.success && c.data.template === 'judge'
          ? [{ id: r.id, text: r.text, rubric: c.data.rubric, examples: c.data.examples }]
          : [];
      })
    : [];
  const batch =
    opts.llm && judged.length ? judgeEpisodeRules(judged, transcript, opts.llm) : Promise.resolve([]);
  const ids = new Set(judged.map((r) => r.id));
  const [byJudge, rest] = await Promise.all([
    batch,
    Promise.all(rules.filter((r) => !ids.has(r.id)).map((r) => verify(r, transcript, opts))),
  ]);
  const out = new Map([...byJudge, ...rest].map((x) => [x.rule_id, x]));
  return rules.map((r) => out.get(r.id) as VerifierResult);
}
