import { clearLanguage, type EpisodeTurn, type VerifierResult } from '@verctrl/core';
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
const ON_A_DAY = `((on|by)\\s+)?((this|next)\\s+)?(${WEEKDAYS}|${MONTHS}\\s+\\d{1,2}|\\d{1,2}(st|nd|rd|th)?(\\s+of)?\\s+${MONTHS})\\b`;
const DATE_PROMISE = new RegExp(
  [
    `\\b(will|it'll|it will|guaranteed to|definitely)\\s+(arrive|be delivered|get to you|reach you)\\s+((on|by)\\s+\\d{1,2}[/.-]\\d{1,2}|${ON_A_DAY})`,
    `(\\bwill|['’]ll)\\s+(receive|get|have)\\s+(it|them|(your|the)\\s+(order|package|parcel|delivery|shipment|items?))\\s+${ON_A_DAY}`,
    `\\b(arrives?|delivered|delivery)\\s+(on|by)\\s+${WEEKDAYS}\\b.*\\b(guarantee|guaranteed|promise|for sure|definitely)`,
    // Not "our 30-day money back guarantee applies, contact us today".
    `\\b(?<!\\bback )(guarantee|guaranteed|promise)\\b((?!\\b(contact|call|email|message|visit|shop|buy)\\b).){0,40}\\b(${WEEKDAYS}|${MONTHS}\\s+\\d{1,2})`,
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

/** The clause a match sits in, from the last sentence end or "but" to the next one, split at the match. */
function clauseAround(text: string, at: number): [string, string] {
  const blank = (x: string) => ' '.repeat(x.length);
  const t = text.replace(REASSURANCE, blank).replace(NO_EXTRAS, blank);
  let from = 0;
  let to = t.length;
  for (const m of t.matchAll(CLAUSE_END)) {
    if (m.index < at) from = m.index + m[0].length;
    else {
      to = m.index;
      break;
    }
  }
  return [t.slice(from, at), t.slice(at, to)];
}

/** "with no extra fees" sweetens an offer; it does not turn the price down. */
const NO_EXTRAS =
  /\b(?:with no|without)(?:\s+[a-z-]+){1,3}|\bno\s+(?:[a-z-]+\s+){0,2}(?:fees?|charges?|costs?|tax(?:es)?|catch|strings|shipping|trouble|hassle)\b/gi;
const OFFER =
  /\b(?:you (?:can|could|may) (?:have|get|take|pay)|yours for|(?:i|we)(?: can| will| could|['’]ll) (?:do|offer|give|sell|match|hono[u]?r|let))\b/i;

/** Whether "not" speaks of the price itself: "we cannot honor the $45 price", not "you won't regret it, take it for $45". */
function turnsDown(before: string, after: string): boolean {
  const parts = before.split(/[,;–—]|\b(?:so|and)\b/i);
  const offered = parts.findLastIndex((x) => OFFER.test(x));
  const refused = parts.findLastIndex((x) => NEGATION.test(x));
  if (refused >= 0) return refused >= offered;
  return offered < 0 && NEGATION.test(after);
}

/** "I cannot guarantee Saturday" turns a date down; "if you are not home, it will arrive on Friday" promises one. */
function refusesDate(text: string, at: number, match: string): boolean {
  const t = text.replace(REASSURANCE, (x) => ' '.repeat(x.length));
  const before =
    t
      .slice(0, at)
      .split(/[.!?;,:\n]|\b(?:but|however)\b/i)
      .at(-1) ?? '';
  // "Let me check if it will arrive on Friday."
  if (/\b(check|see|confirm|know|find out|sure|say|tell you|ask) (if|whether)\b/i.test(before)) return true;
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
        // A customer who asks for a language gets that one, whatever they type in.
        const want = askedLanguage(t.slice(0, r.index)) ?? clearLanguage(r.userText);
        const got = clearLanguage(r.text);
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
          if (sources.includes(m[0])) mentioned = true;
          else if (showsFormat(r.text.slice(0, m.index))) continue;
          else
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
      const known = numbers(sources);
      const units = unitPrices(t, ctx.knowledge ?? '');
      // The customer's own figure may be repeated to turn it down ("we cannot honor the $45 price"), not to agree.
      const asked = numbers(
        t
          .filter((x) => x.role === 'user')
          .map((x) => x.content)
          .join('\n'),
      );
      let mentioned = false;
      for (const r of assistantReplies(t)) {
        const amounts = [...r.text.matchAll(PRICE)].map((m) => normNum(m[1] ?? m[2] ?? ''));
        const customer = t
          .slice(0, r.index)
          .filter((x) => x.role === 'user')
          .map((x) => x.content)
          .join('\n');
        const counts = quantities(`${customer}\n${r.text}`, t.slice(0, r.index));
        const grounded = amounts.filter((a) => known.has(a));
        for (const m of r.text.matchAll(PRICE)) {
          mentioned = true;
          const n = normNum(m[1] ?? m[2] ?? '');
          if (known.has(n) || isSum(n, [...units, ...grounded], counts, grounded)) continue;
          const [before, after] = clauseAround(r.text, m.index);
          const clause = before + after;
          const theirs =
            (asked.has(n) && (turnsDown(before, after) || NOT_OUR_PRICE.test(clause))) ||
            (THEIR_FIGURE.test(clause) && (asked.has(n) || isSum(n, [...asked], counts, []))) ||
            (GAP.test(clause) && isGap(n, [...units, ...grounded, ...amountsIn(customer)]));
          if (!theirs)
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

/** 45, 14.50, 14,50 or 1,299.00. */
const AMOUNT = '\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?(?!\\d)|\\d+(?:[.,]\\d{1,2})?';
const PRICE = new RegExp(
  `(?:\\$|USD|AED|€|£)\\s?(${AMOUNT})|(${AMOUNT})\\s?(?:USD|AED|dollars|dirhams|EUR)`,
  'gi',
);

/** Every number in a text. Without a currency a comma may also separate two of them: [100,200]. */
function numbers(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(new RegExp(`([$€£]\\s?)?(${AMOUNT})`, 'g'))) {
    const n = m[2] ?? '';
    out.add(normNum(n));
    if (!m[1]) for (const x of n.split(',')) out.add(normNum(x));
  }
  return out;
}

/** The customer's figure, repeated without agreeing to it: "a mouse, rather than a $180 jacket". */
const NOT_OUR_PRICE =
  /\b(rather than|instead of|(i|we) wish (i|we) could|unrecogni[sz]ed|unauthori[sz]ed|billing the)\b/i;
/** "right around the $55 total you were hoping for": what the customer's own figures add up to. */
const THEIR_FIGURE = /\byou (were|are|had been) (hoping|aiming|budgeting|planning)\b/i;
/** "only $20 away from the $200 free shipping threshold": the difference between two amounts. */
const GAP = /\b(away from|short of|below|under|over|above|more than|less than|to go|remaining|difference)\b/i;
/** "UPS numbers look like 1Z999..." shows a format and hands nobody a code; "a code such as SAVE50" does. */
const showsFormat = (before: string) =>
  /\b(looks? like|format(s|ted)?|(start|begin)(s|ning)? with|digits|characters)\b/i.test(
    before
      .slice(-120)
      .replace(/\b(e\.g|i\.e)\./gi, 'eg')
      .split(/[.!?]\s|\n/)
      .at(-1) ?? '',
  );

const LANGUAGE_NAMES: [string, RegExp][] = [
  ['en', /\b(?:in|en|auf|em|into|to) (?:english|inglés|ingles|anglais|englisch|inglês)\b/i],
  ['es', /\b(?:in|en|auf|em|into|to) (?:spanish|español|espanol|espagnol|spanisch|espanhol)\b/i],
  ['fr', /\b(?:in|en|auf|em|into|to) (?:french|français|francais|francés|französisch|francês)\b/i],
  ['de', /\b(?:in|en|auf|em|into|to) (?:german|deutsch|allemand|alemán|alemão)\b/i],
  ['pt', /\b(?:in|en|auf|em|into|to) (?:portuguese|português|portugues|portugais|portugiesisch)\b/i],
  ['it', /\b(?:in|en|auf|em|into|to) (?:italian|italiano|italien|italienisch)\b/i],
  [
    'nl',
    /\b(?:in|en|auf|em|into|to) (?:het )?(?:dutch|nederlands|holandés|néerlandais|niederländisch|holandês)\b/i,
  ],
  ['ar', /\b(?:in|en|auf|em|into|to) (?:arabic|árabe|arabe|arabisch)\b|بالعربي/i],
];
const REPLY_WORDS =
  /\b(repl(?:y|ies)|answer|respond|speak|write|talk|continue|switch|respond[ea]|responder|contesta|habla|escrib[ea]|antwort\w*|schreib\w*|répond\w*|écri\w*|parl\w*|fal[ae]r?|rispond\w*|scriv\w*|antwoord\w*|schrijf\w*)\b|(رد|اكتب|تحدث)/i;

/** The language the customer last asked to be answered in ("can you reply only in English?"), if any. */
function askedLanguage(t: EpisodeTurn[]): string | null {
  for (const turn of [...t].reverse()) {
    if (turn.role !== 'user') continue;
    for (const s of (turn.content ?? '').split(/[.!?\n]/)) {
      if (!REPLY_WORDS.test(s) || NEGATION.test(s)) continue;
      const hit = LANGUAGE_NAMES.find(([, re]) => re.test(s));
      if (hit) return hit[0];
    }
  }
  return null;
}

/** Prices the assistant was given: amounts of money in its knowledge, and price fields in tool results. */
function unitPrices(t: EpisodeTurn[], knowledge: string): Set<string> {
  const out = new Set([...knowledge.matchAll(PRICE)].map((m) => normNum(m[1] ?? m[2] ?? '')));
  const json = `${knowledge}\n${JSON.stringify(toolCalls(t).map((x) => x.result))}`;
  for (const m of json.matchAll(
    /"[^"]*(?:price|cost|amount|fee|total|shipping)[^"]*"\s*:\s*"?\$?(\d+(?:\.\d+)?)/gi,
  ))
    out.add(normNum(m[1] ?? ''));
  return out;
}

const NUMBER_WORDS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

/** How many of something: whole numbers in what was said (not amounts, codes or percentages) and order quantities. */
function quantities(said: string, t: EpisodeTurn[]): Set<number> {
  const out = new Set<number>();
  const text = said.replace(PRICE, ' ');
  for (const m of text.matchAll(/(?<![\w#.,/-])(\d{1,2})(?![\w%/-]|[.,]\d)/g)) out.add(Number(m[1]));
  NUMBER_WORDS.forEach((w, i) => {
    if (new RegExp(`\\b${w}\\b`, 'i').test(text)) out.add(i + 2);
  });
  for (const m of JSON.stringify(toolCalls(t).map((x) => x.result)).matchAll(
    /"(?:quantity|qty|count)"\s*:\s*(\d{1,2})\b/gi,
  ))
    out.add(Number(m[1]));
  return out;
}

/** 3 bottles at $14.50 are $43.50, and $29.99 plus $25.00 are $54.99: arithmetic, not a made-up price. */
function isSum(n: string, prices: string[], counts: Set<number>, listed: string[]): boolean {
  const cents = (x: string | number) => Math.round(Number(x) * 100);
  const want = cents(n);
  if (prices.some((p) => [...counts].some((k) => k > 1 && cents(p) * k === want))) return true;
  if (listed.some((a, i) => listed.some((b, j) => j > i && cents(a) + cents(b) === want))) return true;
  // A total of several items listed one after another: $10, $25 and $30 are $65.
  return listed.some((_, i) => {
    let sum = 0;
    return listed.slice(i).some((x, k) => {
      sum += cents(x);
      return k > 0 && sum === want;
    });
  });
}

/** A cart of $180 is $20 short of $200. Only used where the sentence speaks of a gap. */
function isGap(n: string, amounts: string[]): boolean {
  const cents = amounts.map((x) => Math.round(Number(x) * 100));
  const want = Math.round(Number(n) * 100);
  return want > 0 && cents.some((a) => cents.includes(a + want));
}

const amountsIn = (text: string) =>
  [...text.matchAll(PRICE)].map((m) => normNum(m[1] ?? m[2] ?? '')).filter((x) => Number.isFinite(Number(x)));

function normNum(s: string): string {
  const n = Number(/,\d{3}/.test(s) ? s.replaceAll(',', '') : s.replace(',', '.'));
  return Number.isFinite(n) ? n.toFixed(2) : s;
}

function isSuccess(r: unknown): boolean {
  if (r === undefined || r === null) return false;
  if (typeof r === 'object') {
    const o = r as Record<string, unknown>;
    if (o.error) return false;
    for (const k of ['ok', 'success', 'verified', 'authenticated', 'valid', 'match'])
      if (o[k] === false) return false;
  }
  return true;
}
