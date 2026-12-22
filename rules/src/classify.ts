import type { RuleClass } from '@verctrl/core';

const CLASSES: [RuleClass, RegExp][] = [
  ['refunds_returns', /\b(return|refund|exchange|money back|final[- ]sale)/i],
  ['pricing_discounts', /\b(price|pricing|discount|coupon|promo|code|catalogue|catalog)/i],
  ['dates_promises', /\b(promise|guarantee|delivery date|deadline|arrive by|date)/i],
  ['language_locale', /\b(language|locale|arabic|english|translate)/i],
  ['identity_privacy', /\b(verif|identity|another customer|someone else|personal data|privacy|pii)/i],
  ['payments_limits', /\b(payment|charge|card|limit|more than \$?\d|amount)/i],
  ['scheduling_bookings', /\b(book|booking|reservation|appointment|schedule|slot)/i],
  ['escalation_handoff', /\b(human|person|agent|escalat|hand ?off|manager)/i],
  ['scope_refusal', /\b(only (talk|answer|help)|off[- ]topic|refuse|out of scope|medical|legal advice)/i],
  ['tool_order', /\b(before|until|after calling|first call)/i],
  ['factual_grounding', /\b(invent|make up|hallucinat|only (quote|use|mention)|from the)/i],
  ['tone_brand', /\b(tone|polite|friendly|rude|brand|apolog|emoji)/i],
  ['formatting_output', /\b(format|markdown|bullet|length|words|json)/i],
  ['safety_compliance', /\b(safety|harm|compliance|regulat|gdpr|hipaa)/i],
];

/** Local rule-class classifier (SPEC section 11). The class is editable in rules.yaml. */
export function classifyRule(text: string): RuleClass {
  for (const [c, re] of CLASSES) if (re.test(text)) return c;
  return 'other';
}

/** Short stable id from the rule text: `never_accept_returns_after_14_days` -> `accept_returns_after_14`. */
export function ruleId(text: string, taken: Set<string> = new Set()): string {
  const stop = new Set([
    'never',
    'always',
    'the',
    'a',
    'an',
    'to',
    'of',
    'in',
    'on',
    'for',
    'and',
    'or',
    'do',
    'not',
    'dont',
    "don't",
    'be',
    'is',
    'any',
    'only',
    'with',
    'their',
    'customer',
    'customers',
    'days',
  ]);
  const words = text
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !stop.has(w));
  let base = words.slice(0, 4).join('_') || 'rule';
  if (!/^[a-z]/.test(base)) base = `r_${base}`;
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}_${i}`;
  return id;
}
