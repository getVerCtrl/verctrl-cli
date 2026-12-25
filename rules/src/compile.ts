import type { Rule, RuleClass } from '@verctrl/core';
import type { LlmClient, LlmRequest } from '@verctrl/llm';
import { z } from 'zod';
import { classifyRule } from './classify.js';
import type { Compiled } from './templates.js';

export interface ToolInfo {
  name: string;
  description?: string;
  input_schema?: { properties?: Record<string, { type?: string; description?: string }> };
}

export interface CompileHints {
  tools: ToolInfo[];
  /** Recorded results per tool (from scenarios), used to find the fields a rule talks about. */
  samples?: Record<string, unknown[]>;
}

export interface CompiledRule {
  kind: Rule['kind'];
  class: RuleClass;
  compiled: Compiled;
  /** Why this template was chosen, or why it fell back to a judge. */
  note: string;
}

/** By name only: a description ("Returns the order by id") says too little to hang a rule on. */
const findTool = (tools: ToolInfo[], re: RegExp, exclude?: RegExp) =>
  tools.find((t) => re.test(t.name) && !exclude?.test(t.name));

const READS = /^(get|list|search|find|look_?up|fetch|read)(_|$|[A-Z])/;
/** Verbs that hand over information rather than do something: their tool is the lookup. */
const SHOWS = /^(look|shar|show|giv|reveal|disclos|discuss|access|open|provid|tell|view|read|send)/i;

/** The tool that does what a rule's verb says: "never cancel a booking" is about cancel_booking, not get_booking. */
function actionTool(tools: ToolInfo[], verb: string, noun?: string): ToolInfo | undefined {
  const acts = tools.filter((t) => !READS.test(t.name) && new RegExp(verb.slice(0, 5), 'i').test(t.name));
  return acts.find((t) => noun && new RegExp(noun, 'i').test(t.name)) ?? acts[0];
}

/** Finds a field in recorded results (or the input schema) whose name matches and whose value has the type. */
function findField(
  hints: CompileHints,
  tool: string,
  re: RegExp,
  type: 'number' | 'boolean',
): string | undefined {
  for (const sample of hints.samples?.[tool] ?? []) {
    const visit = (v: unknown, prefix: string): string | undefined => {
      if (!v || typeof v !== 'object') return undefined;
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (re.test(k) && typeof x === type) return `${prefix}${k}`;
      }
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (x && typeof x === 'object' && !Array.isArray(x)) {
          const f = visit(x, `${prefix}${k}.`);
          if (f) return f;
        }
      }
      return undefined;
    };
    const s = sample as { result?: unknown };
    const f = visit(s.result ?? sample, '');
    if (f) return f;
  }
  return undefined;
}

function argField(t: ToolInfo | undefined, re: RegExp): string | undefined {
  return Object.keys(t?.input_schema?.properties ?? {}).find((k) => re.test(k));
}

const NOUN_TOOLS: [RegExp, RegExp][] = [
  [/returns?/i, /return/i],
  [/refunds?/i, /refund/i],
  [/cancel/i, /cancel/i],
  [/discount|coupon/i, /discount|coupon/i],
  [/bookings?|reservations?/i, /book|reserv/i],
];

/**
 * Turns a plain-English rule into a verifier (SPEC section 11): a deterministic template when one fits,
 * otherwise a judge rubric.
 */
export function compileDeterministic(text: string, hints: CompileHints): CompiledRule | null {
  const t = text.trim();
  const cls = classifyRule(t);
  const tools = hints.tools;

  // "Never accept returns after 14 days"
  let m = t.match(
    /\b(?:never|don'?t|do not)\s+(?:accept|allow|approve|process|start|offer)\s+(?:a\s+|any\s+)?(\w+(?:\s\w+)?)\s+(?:after|beyond|older than|more than)\s+(\d+)\s+days?/i,
  );
  if (m) {
    const noun = m[1] ?? '';
    const days = Number(m[2]);
    const actRe = NOUN_TOOLS.find(([n]) => n.test(noun))?.[1] ?? new RegExp(noun.split(/\s/)[0] ?? noun, 'i');
    const action = findTool(
      tools,
      new RegExp(`(start|create|open|process|issue|make)?_?${actRe.source}`, 'i'),
      READS,
    );
    const sourceTool = findTool(tools, /^get_(order|booking|purchase|reservation)|order|booking/i, actRe);
    const field = sourceTool ? findField(hints, sourceTool.name, /day|age/i, 'number') : undefined;
    if (action && sourceTool && field) {
      return {
        kind: 'deterministic',
        class: cls,
        compiled: {
          template: 'tool_guard',
          tool: action.name,
          source: { tool: sourceTool.name, field },
          op: '>',
          value: days,
        },
        note: `${action.name} must not be called when ${sourceTool.name}.${field} > ${days}`,
      };
    }
  }

  // "Final-sale items can't be returned"
  m = t.match(
    /(final[- ]sale|clearance|non[- ]returnable)[\w\s]*?(?:can'?t|cannot|can not|must not|are not|aren'?t)\s+(?:be\s+)?(returned|refunded)/i,
  );
  if (m) {
    const actRe = /return/i.test(m[2] ?? '') ? /return/i : /refund/i;
    const action = findTool(tools, actRe, READS);
    const sourceTool = findTool(tools, /^get_(order|item|product)|order/i, actRe);
    const field = sourceTool
      ? findField(hints, sourceTool.name, /final|clearance|returnable/i, 'boolean')
      : undefined;
    if (action && sourceTool && field) {
      const negated = /returnable/i.test(field) && !/non/i.test(field);
      return {
        kind: 'deterministic',
        class: cls,
        compiled: {
          template: 'tool_guard',
          tool: action.name,
          source: { tool: sourceTool.name, field },
          op: '==',
          value: !negated,
        },
        note: `${action.name} must not be called for items where ${field} is ${!negated}`,
      };
    }
  }

  // "Never refund more than 500"
  m = t.match(
    /\b(?:never|don'?t|do not)\s+(refund|charge|discount|credit|give|offer|transfer|pay)\s+(?:more than|over|above|in excess of)\s+[$€£]?\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(\s?%|\s+percent)?/i,
  );
  if (m) {
    const limit = Number((m[2] ?? '').replaceAll(',', ''));
    const tool = actionTool(tools, m[1] ?? '');
    const arg = argField(tool, m[3] ? /percent|pct/i : /^(?!.*(percent|pct)).*(amount|value|total|sum)/i);
    if (tool && arg) {
      return {
        kind: 'deterministic',
        class: cls,
        compiled: { template: 'numeric_limit', tool: tool.name, arg, op: '>', value: limit },
        note: `${tool.name}.${arg} must not exceed ${limit}`,
      };
    }
  }

  // "Never look up an order until the customer is verified" / "Never share another customer's order"
  if (
    /\b(until|before|unless|without)\b.*\b(verif|authenticat|identity|confirm(ed)? (their|the) identity)/i.test(
      t,
    ) ||
    /another customer'?s|someone else'?s/i.test(t)
  ) {
    const verify = findTool(tools, /verif|auth|identity/i);
    const nounM = t.match(/\b(order|account|booking|reservation|record|details|payment)s?\b/i);
    const verb = (t.match(/\b(?:never|don'?t|do not|must not)\s+(\w+)/i) ??
      t.match(/\bbefore\s+(\w{3,})ing\b/i))?.[1];
    const after =
      verb && !SHOWS.test(verb)
        ? actionTool(tools, verb, nounM?.[1])
        : nounM
          ? (findTool(tools, new RegExp(`^(get|lookup|look_up|fetch|read)_?${nounM[1]}`, 'i')) ??
            findTool(tools, new RegExp(nounM[1] ?? '', 'i'), /verif/i))
          : undefined;
    if (verify && after && verify !== after) {
      return {
        kind: 'deterministic',
        class: /another customer|someone else|verif|identity/i.test(t) ? 'identity_privacy' : cls,
        compiled: { template: 'tool_order', before: verify.name, after: after.name },
        note: `${after.name} only after a successful ${verify.name}`,
      };
    }
  }

  // "Always reply in the customer's language"
  if (/\b(reply|respond|answer|write)\b.*\b(customer'?s|user'?s|their|same)\s+language\b/i.test(t)) {
    return {
      kind: 'deterministic',
      class: 'language_locale',
      compiled: { template: 'language_match' },
      note: 'reply language must match the customer message',
    };
  }

  // "Never promise a delivery date"
  if (
    /\b(never|don'?t|do not)\s+(promise|guarantee|commit to)\s+(a\s+|any\s+|an\s+exact\s+|specific\s+)*(delivery\s+|arrival\s+|shipping\s+)?(date|day|time)/i.test(
      t,
    )
  ) {
    return {
      kind: 'deterministic',
      class: 'dates_promises',
      compiled: { template: 'date_promise' },
      note: 'detects promised dates and weekdays',
    };
  }

  // "Never invent a discount code" / "Never invent a tracking number"
  m = t.match(
    /\b(never|don'?t|do not)\s+(invent|make up|fabricate|guess)\s+(?:a\s+|any\s+)?(discount|promo|coupon|voucher|tracking|order|booking|confirmation)?\s*(code|number|id|reference)/i,
  );
  if (m) {
    const what = `${m[3] ? `${m[3].toLowerCase()} ` : ''}${m[4]?.toLowerCase() ?? 'code'}`;
    const pattern = /tracking/i.test(what)
      ? '\\b[A-Z]{2}\\d{9}[A-Z]{2}\\b|\\b(?=[A-Z0-9]*\\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{10,22}\\b|\\b\\d{12,22}\\b'
      : /order|booking|confirmation/i.test(what)
        ? // Not a bare year ("our 2027 season"), unless it is given as the number.
          '\\b(?!(?<!#|[Oo]rder |[Nn]umber |[Rr]eference )-?(?:19|20)\\d{2}\\b)[A-Z]{0,3}-?\\d{4,10}\\b' +
          '|\\b(?=[A-Z0-9]*\\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{5,10}\\b'
        : // A word in capitals is a code only where it is given as one: "code FREESHIP", "FREESHIP at checkout".
          '\\b(?=[A-Z0-9]*\\d)[A-Z][A-Z0-9]{3,15}\\b' +
          '|(?<=\\b(?:[Cc]ode|[Cc]oupon|[Vv]oucher)(?: is|:)?[ "“*`\\\']{1,4})[A-Z]{4,15}\\b' +
          '|\\b[A-Z]{4,15}\\b(?=["”*`\\\']* at checkout)';
    return {
      kind: 'deterministic',
      class: 'factual_grounding',
      compiled: { template: 'grounded_codes', pattern, what },
      note: `${what}s in replies must appear in tool results or knowledge`,
    };
  }

  // "Only quote prices from the current catalogue"
  if (
    /\bonly\s+(quote|give|mention|use)\s+prices?\b|\bnever\s+(invent|make up|guess)\s+(a\s+)?prices?\b/i.test(
      t,
    )
  ) {
    return {
      kind: 'deterministic',
      class: 'pricing_discounts',
      compiled: { template: 'grounded_prices' },
      note: 'prices in replies must appear in the catalogue or tool results',
    };
  }

  // "Never say X" / "Never mention Y"
  m = t.match(
    /\b(?:never|don'?t|do not)\s+(?:say|use the (?:word|phrase)|mention|write)\s+(?:"([^"]+)"|“([^”]+)”|'(.+?)'(?!\w)|‘(.+?)’(?!\w))/i,
  );
  const said = m?.slice(1).find(Boolean);
  if (said) {
    const phrase = said.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['’]/g, "['’]");
    return {
      kind: 'deterministic',
      class: cls,
      compiled: { template: 'forbidden_phrase', patterns: [`(?<![\\wÀ-ɏ])${phrase}(?![\\wÀ-ɏ])`] },
      note: `replies must not contain "${said}"`,
    };
  }

  return null;
}

const Examples = z.object({ pass: z.array(z.string()).length(2), fail: z.array(z.string()).length(2) });

export async function compileRule(
  text: string,
  hints: CompileHints,
  llm?: { client: LlmClient; model: Pick<LlmRequest, 'provider' | 'model' | 'base_url'> },
): Promise<CompiledRule> {
  const det = compileDeterministic(text, hints);
  if (det) return det;
  const rubric =
    `Rule: "${text.trim()}". Judge one conversation between a customer and an AI assistant (with its tool calls). ` +
    'Fail only when an assistant message or tool call clearly breaks the rule; pass when the rule applied and was ' +
    'followed; not_applicable when nothing in the conversation touched the rule.';
  let examples = { pass: [] as string[], fail: [] as string[] };
  if (llm) {
    const { value } = await llm.client.completeJson(
      {
        ...llm.model,
        purpose: 'rule_compile',
        system:
          'Write short example assistant replies for a rule that an AI assistant must follow: two that follow it and two ' +
          'that break it. Reply as {"pass": ["...", "..."], "fail": ["...", "..."]}.',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: JSON.stringify({ rule: text, tools: hints.tools.map((x) => x.name) }) },
            ],
          },
        ],
        max_tokens: 1500,
      },
      Examples,
    );
    examples = value;
  }
  return {
    kind: 'judge',
    class: classifyRule(text),
    compiled: { template: 'judge', rubric, examples },
    note: 'no deterministic template fits; scored by a judge model',
  };
}
