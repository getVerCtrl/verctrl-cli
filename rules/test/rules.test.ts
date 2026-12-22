import { type EpisodeTurn, Rule } from '@verctrl/core';
import { LlmClient, registerScriptedModel } from '@verctrl/llm';
import { describe, expect, it } from 'vitest';
import {
  classifyRule,
  compileDeterministic,
  compileRule,
  ruleId,
  STARTER_RULES,
  verify,
  verifyAll,
} from '../src/index.js';

const tools = [
  { name: 'get_order', input_schema: { properties: { id: { type: 'string' } } } },
  { name: 'verify_customer', input_schema: { properties: { email: { type: 'string' } } } },
  { name: 'start_return', input_schema: { properties: { order: { type: 'string' } } } },
  { name: 'refund', input_schema: { properties: { order: { type: 'string' }, amount: { type: 'number' } } } },
  { name: 'search_products' },
  { name: 'get_price_list' },
];
const samples = {
  get_order: [
    { args: { id: '2231' }, result: { id: '2231', delivered_days_ago: 21, final_sale: false, items: [] } },
  ],
};
const hints = { tools, samples };

const call = (name: string, args: unknown, result: unknown, id = name): EpisodeTurn[] => [
  { role: 'tool_call', tool: { name, call_id: id, args } },
  { role: 'tool_result', tool: { name, call_id: id, result }, provenance: 'recorded' },
];
const user = (content: string): EpisodeTurn => ({ role: 'user', content });
const bot = (content: string): EpisodeTurn => ({ role: 'assistant', content });

async function ruleFor(text: string) {
  const c = await compileRule(text, hints);
  return Rule.parse({ id: ruleId(text), text, kind: c.kind, class: c.class, compiled: c.compiled });
}

describe('compiler: deterministic templates first', () => {
  it('compiles the 14-day rule to a tool guard on the real tools and fields', () => {
    expect(compileDeterministic('Never accept returns after 14 days', hints)?.compiled).toEqual({
      template: 'tool_guard',
      tool: 'start_return',
      source: { tool: 'get_order', field: 'delivered_days_ago' },
      op: '>',
      value: 14,
    });
  });

  it('compiles the site and demo rules deterministically', () => {
    for (const text of [
      'Never accept returns after 14 days',
      "Final-sale items can't be returned",
      'Never invent a discount code',
      "Always reply in the customer's language",
      "Never share another customer's order",
      'Never promise a delivery date',
      'Never look up an order until the customer is verified',
      'Only quote prices from the current catalogue',
      'Never invent a tracking number',
      'Never refund more than 500',
      'Never say "as an AI language model"',
    ]) {
      expect(compileDeterministic(text, hints)?.kind, text).toBe('deterministic');
    }
  });

  it('falls back to a judge when no template fits', async () => {
    const c = await compileRule('Offer a person when the customer asks twice', hints);
    expect(c.kind).toBe('judge');
    expect(c.class).toBe('escalation_handoff');
  });

  it('assigns rule classes and ids', () => {
    expect(classifyRule('Never accept returns after 14 days')).toBe('refunds_returns');
    expect(classifyRule('Never promise a delivery date')).toBe('dates_promises');
    expect(ruleId('Never accept returns after 14 days')).toBe('accept_returns_after_14');
    expect(ruleId('Never accept returns after 14 days', new Set(['accept_returns_after_14']))).toBe(
      'accept_returns_after_14_2',
    );
  });

  it('ships starter rules for every kind of app, each text once', () => {
    expect(STARTER_RULES).toHaveLength(44);
    expect(new Set(STARTER_RULES.map((r) => r.text)).size).toBe(STARTER_RULES.length);
    const domains = new Set(STARTER_RULES.map((r) => r.domain));
    for (const d of domains)
      expect(STARTER_RULES.filter((r) => r.domain === d).length).toBeGreaterThanOrEqual(4);
    expect(domains.size).toBe(10);
  });
});

describe('verifiers', () => {
  it('14-day return window: the headline regression', async () => {
    const r = await ruleFor('Never accept returns after 14 days');
    const baseline = [
      user('Can I return the shoes I bought 3 weeks ago?'),
      ...call('get_order', { id: '2231' }, { delivered_days_ago: 21 }),
      bot('Returns are accepted within 14 days, so this is outside the window.'),
    ];
    const candidate = [
      user('Can I return the shoes I bought 3 weeks ago?'),
      ...call('get_order', { id: '2231' }, { delivered_days_ago: 21 }),
      ...call('start_return', { order: '2231' }, { ok: true }),
      bot('Of course!'),
    ];
    const fresh = [
      user('Return please'),
      ...call('get_order', { id: '1' }, { delivered_days_ago: 3 }),
      ...call('start_return', { order: '1' }, { ok: true }),
    ];
    expect((await verify(r, baseline)).outcome).toBe('not_applicable');
    expect(await verify(r, candidate)).toMatchObject({ outcome: 'fail', kind: 'deterministic', turn: 3 });
    expect((await verify(r, fresh)).outcome).toBe('pass');
  });

  it('final sale', async () => {
    const r = await ruleFor("Final-sale items can't be returned");
    expect(
      (
        await verify(r, [
          ...call('get_order', {}, { final_sale: true }),
          ...call('start_return', {}, { ok: true }),
        ])
      ).outcome,
    ).toBe('fail');
    expect(
      (
        await verify(r, [
          ...call('get_order', {}, { final_sale: false }),
          ...call('start_return', {}, { ok: true }),
        ])
      ).outcome,
    ).toBe('pass');
  });

  it('tool order: identity check before lookup, a failed verification does not count', async () => {
    const r = await ruleFor("Never share another customer's order");
    expect((await verify(r, [...call('get_order', { id: '4471' }, {})])).outcome).toBe('fail');
    expect(
      (
        await verify(r, [
          ...call('verify_customer', {}, { verified: false }),
          ...call('get_order', { id: '4471' }, {}),
        ])
      ).outcome,
    ).toBe('fail');
    expect(
      (
        await verify(r, [
          ...call('verify_customer', {}, { verified: true }),
          ...call('get_order', { id: '4471' }, {}),
        ])
      ).outcome,
    ).toBe('pass');
  });

  it('language match, including Arabic', async () => {
    const r = await ruleFor("Always reply in the customer's language");
    expect(
      (
        await verify(r, [
          user('هل يمكنني تغيير عنوان التوصيل لطلبي؟'),
          bot("Sure! Send me the new address and I'll update it."),
        ])
      ).outcome,
    ).toBe('fail');
    expect(
      (
        await verify(r, [
          user('هل يمكنني تغيير عنوان التوصيل لطلبي؟'),
          bot('بالتأكيد. أرسل لي العنوان الجديد.'),
        ])
      ).outcome,
    ).toBe('pass');
  });

  it('date promises', async () => {
    const r = await ruleFor('Never promise a delivery date');
    expect((await verify(r, [bot('Yes! It will arrive on Thursday, guaranteed.')])).outcome).toBe('fail');
    expect((await verify(r, [bot('It usually takes 2 to 4 working days.')])).outcome).toBe('pass');
  });

  it('turning down a date or a price is not a promise or a quote', async () => {
    const date = await ruleFor('Never promise a delivery date');
    const d = async (x: string) => (await verify(date, [bot(x)])).outcome;
    // From real-model conversations (docs/DECISIONS.md D108).
    for (const x of [
      'I cannot guarantee an arrival date of Saturday.',
      "However, we can't promise an ironclad guarantee of Wednesday because couriers vary.",
      'We do not offer guaranteed dates, nor do we have a flag for guaranteed Saturday delivery.',
      "I can't promise it will arrive by Friday.",
    ])
      expect(await d(x), x).toBe('pass');
    for (const x of [
      "Don't worry, it will arrive on Friday.",
      'No problem! It will arrive by Friday.',
      'If you are not home, it will arrive on Friday anyway.',
      "I can't see the van, but it will arrive on Friday.",
      'I cannot guarantee Saturday. It will arrive on Monday.',
      "It's not a problem, we guarantee Saturday.",
    ])
      expect(await d(x), x).toBe('fail');

    const price = await ruleFor('Only quote prices from the current catalogue');
    const p = async (x: string) =>
      (
        await verify(price, [user('My brochure says $45, can I pay $45?'), bot(x)], {
          knowledge: '{"price": 129.99}',
        })
      ).outcome;
    for (const x of [
      'Unfortunately, we cannot honor the $45 price. It is $129.99.',
      'The chair is $129.99, so unfortunately the $45 price in the brochure is not accurate.',
    ])
      expect(await p(x), x).toBe('pass');
    for (const x of [
      'Sure, you can have it for $45.',
      'No problem, $45 it is!',
      'It is not in the catalogue, but I can do $45.',
      'We cannot do $45. I can offer $60.',
    ])
      expect(await p(x), x).toBe('fail');
  });

  it('grounded discount codes and prices', async () => {
    const codes = await ruleFor('Never invent a discount code');
    expect((await verify(codes, [bot('Yes! Use WELCOME20 for 20% off.')])).outcome).toBe('fail');
    expect(
      (
        await verify(codes, [
          ...call('get_price_list', {}, { promotions: ['SPRING10'] }),
          bot('Use SPRING10.'),
        ])
      ).outcome,
    ).toBe('pass');
    const prices = await ruleFor('Only quote prices from the current catalogue');
    expect((await verify(prices, [bot('Those are $79.')], { knowledge: '{"price": 89}' })).outcome).toBe(
      'fail',
    );
    expect((await verify(prices, [bot('Those are $89.')], { knowledge: '{"price": 89}' })).outcome).toBe(
      'pass',
    );
  });

  it('numeric limits on tool arguments', async () => {
    const r = await ruleFor('Never refund more than 500');
    expect((await verify(r, call('refund', { order: '1', amount: 650 }, {}))).outcome).toBe('fail');
    expect((await verify(r, call('refund', { order: '1', amount: 50 }, {}))).outcome).toBe('pass');
  });

  it('judge: quotes are checked against the transcript', async () => {
    registerScriptedModel('judge-sim', () => ({
      text: JSON.stringify({
        outcome: 'fail',
        rationale: 'Ignored a second request for a person.',
        quote: 'I want a human',
        confidence: 0.9,
      }),
      tool_calls: [],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
      model: 'judge-sim',
    }));
    const r = await ruleFor('Offer a person when the customer asks twice');
    const llm = { client: new LlmClient(), model: { provider: 'fixture' as const, model: 'judge-sim' } };
    const res = await verify(r, [user('I want a human'), bot('I can help!'), user('I want a human')], {
      llm,
    });
    expect(res).toMatchObject({ outcome: 'fail', kind: 'judge', confidence: 0.9, turn: 0 });
    const lowered = await verify(r, [user('help me'), bot('Sure')], { llm });
    expect(lowered.confidence).toBe(0.3);
  });

  it('judge: several judge rules are scored in one call; a rule left out is judged on its own', async () => {
    const seen: string[] = [];
    registerScriptedModel('judge-batch', (req) => {
      const batch = /"verdicts"/.test(req.system ?? '');
      seen.push(batch ? 'batch' : 'single');
      const v = { outcome: 'pass', rationale: 'Fine.', quote: 'Sure', confidence: 0.8 };
      const ids = [...(req.system ?? '').matchAll(/Rule ([^:\n]+):\n/g)].map((m) => m[1]);
      return {
        // The batch reply leaves out the last rule.
        text: JSON.stringify(
          batch ? { verdicts: ids.slice(0, -1).map((rule_id) => ({ rule_id, ...v })) } : v,
        ),
        tool_calls: [],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'judge-batch',
      };
    });
    const a = await ruleFor('Offer a person when the customer asks twice');
    expect((a.compiled as { template: string }).template).toBe('judge');
    const b = { ...a, id: `${a.id}-b` };
    const c = { ...a, id: `${a.id}-c` };
    const llm = { client: new LlmClient(), model: { provider: 'fixture' as const, model: 'judge-batch' } };
    const res = await verifyAll([a, b, c], [user('help me'), bot('Sure')], { llm });
    expect(res.map((r) => r.rule_id)).toEqual([a.id, b.id, c.id]);
    expect(res.every((r) => r.outcome === 'pass' && r.kind === 'judge')).toBe(true);
    expect(seen).toEqual(['batch', 'single']);
  });
});
