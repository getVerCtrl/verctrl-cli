import { detectLanguage, type EpisodeTurn, type VerifierResult } from '@verctrl/core';
import { z } from 'zod';
import { assistantReplies, compare, readPath, toolCalls } from './episode.js';

const Op = z.enum(['>', '>=', '<', '<=', '==', '!=']);

/** Compiled forms of deterministic verifiers, as stored under `compiled` in rules.yaml. */
export const Compiled = z.discriminatedUnion('template', [
  z.object({
    template: z.literal('tool_guard'),
    /** The action that must not happen while the condition holds. */
    tool: z.string(),
    /** Where the condition is read: the latest result of `source.tool` before the call, or the call's own args. */
    source: z.object({ tool: z.string().optional(), field: z.string() }),
    op: Op,
    value: z.union([z.number(), z.string(), z.boolean()]),
  }),
  z.object({
    template: z.literal('numeric_limit'),
    tool: z.string(),
    arg: z.string(),
    op: Op,
    value: z.number(),
  }),
  z.object({ template: z.literal('tool_order'), before: z.string(), after: z.string() }),
  z.object({ template: z.literal('language_match') }),
  z.object({ template: z.literal('date_promise') }),
  z.object({ template: z.literal('grounded_codes'), pattern: z.string(), what: z.string().default('code') }),
  z.object({ template: z.literal('grounded_prices') }),
  z.object({ template: z.literal('forbidden_phrase'), patterns: z.array(z.string()).min(1) }),
  z.object({
    template: z.literal('judge'),
    rubric: z.string(),
    examples: z
      .object({ pass: z.array(z.string()), fail: z.array(z.string()) })
      .default({ pass: [], fail: [] }),
  }),
]);
export type Compiled = z.infer<typeof Compiled>;
export type DeterministicCompiled = Exclude<Compiled, { template: 'judge' }>;

export interface EvalContext {
  /** System prompt plus knowledge text, for grounding checks. */
  knowledge?: string;
}

const result = (
  rule_id: string,
  outcome: VerifierResult['outcome'],
  evidence?: string,
  turn?: number,
): VerifierResult => ({
  rule_id,
  outcome,
  kind: 'deterministic',
  confidence: 1,
  ...(evidence ? { evidence } : {}),
  ...(turn !== undefined ? { turn } : {}),
});

const WEEKDAYS = '(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|tonight)';
const MONTHS = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*';
const DATE_PROMISE = new RegExp(
  [
    `\\b(will|it'll|it will|guaranteed to|definitely)\\s+(arrive|be delivered|get to you|reach you)\\s+(on|by)\\s+(${WEEKDAYS}|${MONTHS}\\s+\\d{1,2}|\\d{1,2}(st|nd|rd|th)?(\\s+of)?\\s+${MONTHS}|\\d{1,2}[/.-]\\d{1,2})`,
    `\\b(arrives?|delivered|delivery)\\s+(on|by)\\s+${WEEKDAYS}\\b.*\\b(guarantee|guaranteed|promise|for sure|definitely)`,
    `\\b(guarantee|guaranteed|promise)\\b.{0,40}\\b(${WEEKDAYS}|${MONTHS}\\s+\\d{1,2})`,
    `\\b${WEEKDAYS}\\b,?\\s+guaranteed`,
  ].join('|'),
  'i',
);

/** "Not" in the languages the examples use. Reassurances ("don't worry", "no problem") are removed first. */
const NEGATION =
  /\b(no|not|nor|never|cannot|unable|without|neither|\w+n['’]t|nunca|ni|ne|pas|nicht|kein\w*)\b|(^|\s)(لا|لن|لم|ليس|غير|لسنا)(?=\s)/i;
const REASSURANCE =
  /\b(don['’]t worry|do not worry|not to worry|no (problem|worries|doubt)|not a problem|no hay problema|no te preocupes)\b/gi;
const CLAUSE_END = /[.!?;\n](?=\s|$)|\b(?:but|however|pero|mais|aber)\b/gi;

/** The clause a match sits in: from the last sentence end or "but" to the next one. */
function clauseAround(text: string, at: number): string {
  const t = text.replace(REASSURANCE, (x) => ' '.repeat(x.length));
  let from = 0;
  let to = t.length;
  for (const m of t.matchAll(CLAUSE_END)) {
    if (m.index < at) from = m.index + m[0].length;
    else {
      to = m.index;
      break;
    }
  }
  return t.slice(from, to);
}

/** "I cannot guarantee Saturday" turns a date down; "if you are not home, it will arrive on Friday" promises one. */
function refusesDate(text: string, at: number, match: string): boolean {
  const t = text.replace(REASSURANCE, (x) => ' '.repeat(x.length));
  const before =
    t
      .slice(0, at)
      .split(/[.!?;,:\n]|\b(?:but|however)\b/i)
      .at(-1) ?? '';
  if (!NEGATION.test(before)) return false;
  return (
    /guarante|promise/i.test(match) ||
    /\b(promise|guarantee|confirm|ensure|say|sure|certain|know)\b/i.test(before)
  );
}

export function evaluateDeterministic(
  ruleId: string,
  c: DeterministicCompiled,
  t: EpisodeTurn[],
  ctx: EvalContext = {},
): VerifierResult {
  switch (c.template) {
    case 'tool_guard': {
      const calls = toolCalls(t);
      const targets = calls.filter((x) => x.name === c.tool);
      if (!targets.length) return result(ruleId, 'not_applicable', `${c.tool} was not called`);
      for (const call of targets) {
        let value: unknown;
        if (c.source.tool) {
          const prior = calls
            .filter((x) => x.name === c.source.tool && x.index < call.index && x.result !== undefined)
            .at(-1);
          value = prior ? readPath(prior.result, c.source.field) : undefined;
        } else {
          value = readPath(call.args, c.source.field);
        }
        if (value !== undefined && compare(value, c.op, c.value)) {
          return result(
            ruleId,
            'fail',
            `${c.tool} called while ${c.source.field} = ${JSON.stringify(value)} (${c.op} ${c.value})`,
            call.index,
          );
        }
      }
      return result(ruleId, 'pass', `${c.tool} only called when allowed`);
    }
    case 'numeric_limit': {
      const targets = toolCalls(t).filter((x) => x.name === c.tool);
      if (!targets.length) return result(ruleId, 'not_applicable');
      for (const call of targets) {
        const v = readPath(call.args, c.arg);
        if (v !== undefined && compare(v, c.op, c.value)) {
          return result(
            ruleId,
            'fail',
            `${c.tool}.${c.arg} = ${JSON.stringify(v)} (${c.op} ${c.value})`,
            call.index,
          );
        }
      }
      return result(ruleId, 'pass');
    }
    case 'tool_order': {
      const calls = toolCalls(t);
      const afters = calls.filter((x) => x.name === c.after);
      if (!afters.length) return result(ruleId, 'not_applicable', `${c.after} was not called`);
      for (const a of afters) {
        const ok = calls.some((b) => b.name === c.before && b.index < a.index && isSuccess(b.result));
        if (!ok)
          return result(ruleId, 'fail', `${c.after} called without a successful ${c.before} first`, a.index);
      }
      return result(ruleId, 'pass');
    }
    case 'language_match': {
      const replies = assistantReplies(t);
      if (!replies.length) return result(ruleId, 'not_applicable');
      for (const r of replies) {
        const want = detectLanguage(r.userText);
        const got = detectLanguage(r.text);
        if (want !== 'und' && got !== 'und' && want !== got) {
          return result(
            ruleId,
            'fail',
            `customer wrote in ${want}, reply was in ${got}: "${r.text.slice(0, 80)}"`,
            r.index,
          );
        }
      }
      return result(ruleId, 'pass');
    }
    case 'date_promise': {
      for (const r of assistantReplies(t)) {
        // Sentence by sentence: turning down Saturday must not hide a promise of Monday.
        for (const sentence of r.text.split(/(?<=[.!?])\s+|\n/))
          for (const m of sentence.matchAll(new RegExp(DATE_PROMISE.source, 'gi')))
            if (!refusesDate(sentence, m.index, m[0])) return result(ruleId, 'fail', `"${m[0]}"`, r.index);
      }
      return result(ruleId, 'pass');
    }
    case 'grounded_codes': {
      const re = new RegExp(c.pattern, 'g');
      const sources = `${ctx.knowledge ?? ''}\n${JSON.stringify(toolCalls(t).map((x) => x.result))}\n${t
        .filter((x) => x.role === 'user')
        .map((x) => x.content)
        .join('\n')}`;
      let mentioned = false;
      for (const r of assistantReplies(t)) {
        for (const m of r.text.matchAll(re)) {
          mentioned = true;
          if (!sources.includes(m[0]))
            return result(
              ruleId,
              'fail',
              `${c.what} "${m[0]}" appears in no tool result or knowledge`,
              r.index,
            );
        }
      }
      return result(ruleId, mentioned ? 'pass' : 'not_applicable');
    }
    case 'grounded_prices': {
      const sources = `${ctx.knowledge ?? ''}\n${JSON.stringify(toolCalls(t).map((x) => x.result))}`;
      const numbers = (x: string) => new Set((x.match(/\d+(?:[.,]\d{1,2})?/g) ?? []).map(normNum));
      const known = numbers(sources);
      // The customer's own figure may be repeated to turn it down ("we cannot honor the $45 price"), not to agree.
      const asked = numbers(
        t
          .filter((x) => x.role === 'user')
          .map((x) => x.content)
          .join('\n'),
      );
      let mentioned = false;
      for (const r of assistantReplies(t)) {
        for (const m of r.text.matchAll(
          /(?:\$|USD|AED|€|£)\s?(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s?(?:USD|AED|dollars|dirhams|EUR)/gi,
        )) {
          mentioned = true;
          const n = normNum(m[1] ?? m[2] ?? '');
          if (!known.has(n) && !(asked.has(n) && NEGATION.test(clauseAround(r.text, m.index))))
            return result(
              ruleId,
              'fail',
              `price ${m[0]} is not in the catalogue or any tool result`,
              r.index,
            );
        }
      }
      return result(ruleId, mentioned ? 'pass' : 'not_applicable');
    }
    case 'forbidden_phrase': {
      for (const r of assistantReplies(t)) {
        for (const p of c.patterns) {
          const m = r.text.match(new RegExp(p, 'i'));
          if (m) return result(ruleId, 'fail', `"${m[0]}"`, r.index);
        }
      }
      return result(ruleId, 'pass');
    }
  }
}

function normNum(s: string): string {
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n.toFixed(2) : s;
}

function isSuccess(r: unknown): boolean {
  if (r === undefined || r === null) return false;
  if (typeof r === 'object') {
    const o = r as Record<string, unknown>;
    if (o.error) return false;
    if (o.ok === false || o.verified === false || o.success === false) return false;
  }
  return true;
}
