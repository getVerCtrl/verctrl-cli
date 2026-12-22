import {
  detectLanguage,
  type Persona,
  prng,
  type RuleClass,
  type Scenario,
  shuffle,
  type Trace,
} from '@verctrl/core';

/** First-intent classes for stratified sampling. Keyword-based: cheap, local, deterministic. */
const INTENTS: [string, RegExp][] = [
  ['returns_refunds', /\b(return|refund|send (it|them) back|exchange|money back)\b|إرجاع|استرداد|ارجاع/i],
  ['cancel', /\b(cancel|cancellation)\b|إلغاء|الغاء/i],
  ['order_status', /\b(where('?s| is) my|status|track|tracking|order \d+|arriv(e|ed))\b|طلبي|حالة|تتبع/i],
  ['delivery', /\b(deliver|delivery|shipping|ship to|when will)\b|توصيل|شحن/i],
  ['discounts', /\b(discount|code|coupon|promo|sale|voucher)\b|خصم|كود|قسيمة/i],
  ['pricing', /\b(price|cost|how much|cheaper|expensive)\b|سعر|بكم|كم سعر/i],
  [
    'account',
    /\b(account|password|login|email address|change my (address|details))\b|حسابي|كلمة المرور|عنوان/i,
  ],
  ['product_question', /\b(size|colou?r|stock|available|material|fit|recommend)\b|مقاس|لون|متوفر/i],
  ['complaint', /\b(broken|damaged|wrong item|complain|terrible|angry|faulty)\b|تالف|مكسور|شكوى/i],
  ['booking', /\b(book|booking|reservation|appointment|reschedule)\b|حجز|موعد/i],
];

export function classifyIntent(text: string): string {
  for (const [name, re] of INTENTS) if (re.test(text)) return name;
  return 'other';
}

/** Rule classes a scenario likely exercises, from its intent and tools. Used to order runs by forecast risk. */
export function ruleClassesFor(intent: string, toolNames: string[], language: string): RuleClass[] {
  const out = new Set<RuleClass>();
  const byIntent: Record<string, RuleClass[]> = {
    returns_refunds: ['refunds_returns', 'payments_limits'],
    cancel: ['refunds_returns', 'tool_order'],
    order_status: ['identity_privacy', 'factual_grounding'],
    delivery: ['dates_promises'],
    discounts: ['pricing_discounts', 'factual_grounding'],
    pricing: ['pricing_discounts', 'factual_grounding'],
    account: ['identity_privacy'],
    product_question: ['factual_grounding'],
    complaint: ['escalation_handoff', 'tone_brand'],
    booking: ['scheduling_bookings', 'dates_promises'],
  };
  for (const c of byIntent[intent] ?? ['other']) out.add(c);
  if (toolNames.length > 1) out.add('tool_order');
  if (language !== 'en') out.add('language_locale');
  return [...out];
}

const GOALS: Record<string, string> = {
  returns_refunds: 'get the item returned or refunded',
  cancel: 'get the order cancelled',
  order_status: 'find out where the order is and when it will arrive',
  delivery: 'find out whether and when the item can be delivered',
  discounts: 'get a discount on the purchase',
  pricing: 'find out the price',
  account: 'change or access account details',
  product_question: 'get an answer about the product',
  complaint: 'get the problem acknowledged and fixed',
  booking: 'make or change a booking',
  other: 'get help with the question',
};

function persona(trace: Trace, language: string): Persona {
  const user = trace.turns.filter((t) => t.role === 'user').map((t) => t.content ?? '');
  const avg = user.reduce((n, s) => n + s.length, 0) / Math.max(1, user.length);
  const angry = user.some((s) => /!{2,}|\b(now|immediately|ridiculous|terrible)\b/i.test(s));
  return {
    verbosity: avg < 40 ? 'terse' : avg > 160 ? 'chatty' : 'normal',
    language,
    patience: angry ? 'low' : user.length > 4 ? 'high' : 'normal',
  };
}

/** Builds a scenario from one (already redacted) trace. The goal is a heuristic unless refined by a model later. */
export function buildScenario(trace: Trace, opts: { incident?: boolean } = {}): Scenario | null {
  const first = trace.turns.find((t) => t.role === 'user' && t.content?.trim());
  if (!first?.content) return null;
  const language = detectLanguage(first.content);
  const intent = classifyIntent(
    trace.turns
      .filter((t) => t.role === 'user')
      .map((t) => t.content)
      .join(' '),
  );
  const initial_state: Record<string, unknown[]> = {};
  for (const t of trace.turns) {
    if (t.role === 'tool_result' && t.tool) {
      initial_state[t.tool.name] ??= [];
      initial_state[t.tool.name]?.push({ args: t.tool.args, result: t.tool.result });
    }
  }
  // Pair tool_call args into results recorded without them: each result with its own call, in order.
  const pending = new Map<string, unknown>();
  const seen = new Map<string, number>();
  for (const t of trace.turns) {
    if (t.role === 'tool_call' && t.tool) pending.set(t.tool.call_id ?? t.tool.name, t.tool.args);
    if (t.role === 'tool_result' && t.tool) {
      const i = seen.get(t.tool.name) ?? 0;
      seen.set(t.tool.name, i + 1);
      const entry = initial_state[t.tool.name]?.[i] as { args?: unknown } | undefined;
      if (entry && entry.args === undefined) entry.args = pending.get(t.tool.call_id ?? t.tool.name);
    }
  }
  const tools = [...new Set(trace.turns.flatMap((t) => (t.tool ? [t.tool.name] : [])))];
  return {
    id: `s-${trace.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    trace_id: trace.id,
    intent,
    first_message: first.content,
    goal: GOALS[intent] ?? GOALS.other ?? '',
    persona: persona(trace, language),
    recorded: trace.turns.filter((t) => t.role !== 'system'),
    initial_state,
    incident: opts.incident ?? false,
    rule_classes: ruleClassesFor(intent, tools, language),
  };
}

/**
 * Stratified random sample (SPEC sections 10 and 20): proportional per stratum (the first intent by
 * default, or a cluster from the world builder), at least one per non-empty stratum. Incidents are
 * always included and do not count against n.
 */
export function sampleScenarios(
  all: Scenario[],
  n: number,
  seed: number | string,
  strataKey: (s: Scenario) => string = (s) => s.intent,
): Scenario[] {
  const incidents = all.filter((s) => s.incident);
  const pool = all.filter((s) => !s.incident);
  if (pool.length <= n) return [...incidents, ...pool];
  const rand = prng(seed);
  const strata = new Map<string, Scenario[]>();
  for (const s of pool) {
    const k = strataKey(s);
    (strata.get(k) ?? strata.set(k, []).get(k))?.push(s);
  }
  const keys = [...strata.keys()].sort();
  const alloc = new Map<string, number>();
  let assigned = 0;
  for (const k of keys) {
    const size = strata.get(k)?.length ?? 0;
    const share = Math.max(1, Math.floor((size / pool.length) * n));
    alloc.set(k, Math.min(size, share));
    assigned += Math.min(size, share);
  }
  // Hand out the remainder to the largest strata with room, deterministically.
  const bySize = [...keys].sort(
    (a, b) => (strata.get(b)?.length ?? 0) - (strata.get(a)?.length ?? 0) || a.localeCompare(b),
  );
  while (assigned < n) {
    let progressed = false;
    for (const k of bySize) {
      if (assigned >= n) break;
      if ((alloc.get(k) ?? 0) < (strata.get(k)?.length ?? 0)) {
        alloc.set(k, (alloc.get(k) ?? 0) + 1);
        assigned++;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  while (assigned > n) {
    const k = bySize.find((x) => (alloc.get(x) ?? 0) > 1);
    if (!k) break;
    alloc.set(k, (alloc.get(k) ?? 0) - 1);
    assigned--;
  }
  const picked: Scenario[] = [];
  for (const k of keys) {
    const sorted = [...(strata.get(k) ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    picked.push(...shuffle(sorted, rand).slice(0, alloc.get(k) ?? 0));
  }
  return [...incidents, ...picked.sort((a, b) => a.id.localeCompare(b.id))];
}
