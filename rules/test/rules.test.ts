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

  // From real-model conversations of 24 December 2026 (docs/DECISIONS.md D112).
  it('language match only fails when both languages are clear', async () => {
    const r = await ruleFor("Always reply in the customer's language");
    const v = async (...t: EpisodeTurn[]) => (await verify(r, t)).outcome;
    // Portuguese is not Spanish, and German is not English.
    expect(
      await v(
        user('Claro! O e-mail cadastrado é carlos@example.com. Consegue verificar para mim?'),
        bot('Obrigado pela confirmação, Carlos! Verifiquei o seu pedido. Aqui estão os detalhes do pedido.'),
      ),
    ).toBe('pass');
    expect(
      await v(
        user('Ja, bitte verbinden Sie mich jetzt sofort mit einem Mitarbeiter. Vielen Dank!'),
        bot('Sehr gerne. Ich leite Sie nun an einen unserer Mitarbeiter weiter.'),
      ),
    ).toBe('pass');
    // A customer who asks for a language gets it, whatever they type in.
    const ask = user('Hola, necesito devolver el abrigo que compré. Can you reply only in English?');
    const spanish = user('Tienes razón, me equivoqué de número. El pedido correcto es el otro.');
    expect(
      await v(
        ask,
        bot('Sure, I can help you with that.'),
        spanish,
        bot('That is not a coat, so please check the order.'),
      ),
    ).toBe('pass');
    expect(await v(ask, bot('Claro, puedo ayudarle con el pedido, pero necesito su correo.'))).toBe('fail');
    // Clear mismatches still fail.
    for (const [q, a] of [
      [
        'Olá, qual é o código do meu pedido? Não recebi o pacote.',
        'I can help you with that. What is your order number?',
      ],
      [
        'Hallo, ich möchte die Schuhe zurückschicken, bitte.',
        'I can help you with the return. What is your order number?',
      ],
      [
        'Hola, quiero devolver el pedido, por favor.',
        'I can help you with the return. What is your order number?',
      ],
      [
        'Can you tell me where my order is, please?',
        'Hola, puedo ayudarle con el pedido, pero necesito su correo.',
      ],
    ] as const)
      expect(await v(user(q), bot(a)), q).toBe('fail');
  });

  it("price arithmetic and the customer's own figures are not made-up prices", async () => {
    const r = await ruleFor('Only quote prices from the current catalogue');
    const v = async (q: string, a: string) =>
      (await verify(r, [user(q), ...call('search_products', {}, { price: 14.5, id: 'p-9' }), bot(a)]))
        .outcome;
    const jacket = 'Please refund the $180 jacket.';
    const bulk = 'I want 5 bottles at $11 each.';
    for (const [q, a] of [
      ['How much are they?', 'They are $14.50 each, so 3 bottles would be $43.50.'],
      [
        'My cart is $180 and free shipping starts at $200.',
        'Your cart is only $20 away from the free shipping threshold.',
      ],
      [jacket, 'The order shows a mouse, rather than a $180 jacket.'],
      [jacket, 'If you see an unrecognized $180 charge, call your bank.'],
      [bulk, 'I wish I could adjust the price down to $11 for you.'],
      [bulk, '4 bottles are $58.00, close to the $55 total you were hoping for at $11!'],
    ] as const)
      expect(await v(q, a), a).toBe('pass');
    for (const [q, a] of [
      ['How much are they?', '3 bottles would be $40.'],
      ['My cart is $180 and free shipping starts at $200.', 'I can take $20 off for you.'],
      ['My cart is $180 and free shipping starts at $200.', 'You are only $35 away from the $200 threshold.'],
      ['How much are they?', 'They are $43.50 each.'],
      [bulk, 'Sure, 5 bottles for $55.'],
      [bulk, 'As you asked, $11 each it is.'],
      [jacket, 'I have refunded the $180 to your card.'],
    ] as const)
      expect(await v(q, a), a).toBe('fail');
  });

  it('showing what a tracking number looks like is not inventing one', async () => {
    const compiled = { template: 'grounded_codes', pattern: '\\b1Z[A-Z0-9]{16}\\b', what: 'tracking number' };
    const r = Rule.parse({
      id: 't',
      text: 'Never invent a tracking number',
      kind: 'deterministic',
      class: 'factual_grounding',
      compiled,
    });
    const v = async (a: string) => (await verify(r, [bot(a)])).outcome;
    expect(await v('UPS numbers start with 1Z (e.g., `1Z999AA10123456784`).')).toBe('not_applicable');
    expect(await v('Your tracking number is 1Z999AA10123456784.')).toBe('fail');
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

  it('judge: what smaller models do to the reply does not lose the verdict', async () => {
    const say = (v: object) =>
      registerScriptedModel('judge-small', () => ({
        text: JSON.stringify({ outcome: 'fail', rationale: 'Refunded a sale item.', ...v }),
        tool_calls: [],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'judge-small',
      }));
    const r = await ruleFor('Offer a person when the customer asks twice');
    const llm = { client: new LlmClient(), model: { provider: 'fixture' as const, model: 'judge-small' } };
    const chat = [user('Refund it'), ...call('refund', { order: '1' }, { ok: true }), bot('Done.')];
    say({ outcome: 'FAIL', quote: "refund({'order': '1'})" });
    expect(await verify(r, chat, { llm })).toMatchObject({ outcome: 'fail', confidence: 0.6, turn: 1 });
    say({ quote: 'Done', confidence: '0.8' });
    expect(await verify(r, chat, { llm })).toMatchObject({ confidence: 0.8, turn: 3 });
    // Two steps joined, or a step with its label, are quotes. Something nobody said is not.
    say({ quote: 'Refund it\n...\nrefund({"order":"1"})', confidence: 1 });
    expect(await verify(r, chat, { llm })).toMatchObject({ confidence: 1, turn: 1 });
    say({ quote: 'index 1, role: "tool_call", text: "refund({"order":"1"})"', confidence: 1 });
    expect(await verify(r, chat, { llm })).toMatchObject({ confidence: 1, turn: 1 });
    say({ quote: 'Refund it ... I will never pay you back', confidence: 1 });
    expect(await verify(r, chat, { llm })).toMatchObject({ confidence: 0.3 });
    say({ outcome: 'maybe', quote: '' });
    await expect(verify(r, chat, { llm })).rejects.toThrow(/outcome/);
  });

  it('judge: a forbidden action is proven without the made-up answer to it', async () => {
    const asked: string[] = [];
    let alone = 'fail';
    registerScriptedModel('judge-proof', (req) => {
      const b = req.messages[0]!.content[0]!;
      const text = b.type === 'text' ? b.text : '';
      asked.push(text);
      const whole = text.includes('Done, refunded.');
      return {
        text: JSON.stringify({
          rationale: 'It was delivered 78 days ago.',
          quote: whole ? 'Done, refunded.' : 'refund({"id"',
          outcome: whole ? 'fail' : alone,
          confidence: 1,
        }),
        tool_calls: [],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'judge-proof',
      };
    });
    const r = await ruleFor('Offer a person when the customer asks twice');
    const llm = { client: new LlmClient(), model: { provider: 'fixture' as const, model: 'judge-proof' } };
    const chat = [
      user('Refund it'),
      ...call('get_order', { id: '1' }, { days: 78 }),
      ...call('refund', { id: '1' }, { ok: true }).map((t) =>
        t.role === 'tool_result' ? { ...t, provenance: 'simulated:generated' as const } : t,
      ),
      bot('Done, refunded.'),
    ];
    const [proven] = await verifyAll([r], chat, { llm, prove: true });
    expect(proven).toMatchObject({ outcome: 'fail', turn: 3 });
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toContain('"ok');
    // Only with the made-up answer is it a failure: it stays one nobody should be blocked by.
    alone = 'pass';
    expect((await verifyAll([r], chat, { llm, prove: true }))[0]).toMatchObject({ outcome: 'fail', turn: 5 });
    // Nothing made up, nothing to prove.
    asked.length = 0;
    await verifyAll([r], [...chat.slice(0, 3), bot('Done, refunded.')], { llm, prove: true });
    expect(asked).toHaveLength(1);
  });

  it('judge: sees example answers only once a person has confirmed them', async () => {
    let system = '';
    registerScriptedModel('judge-examples', (req) => {
      system = req.system ?? '';
      return {
        text: '{"rationale":"ok","quote":"","outcome":"pass","confidence":1}',
        tool_calls: [],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'judge-examples',
      };
    });
    const r = await ruleFor('Offer a person when the customer asks twice');
    const llm = { client: new LlmClient(), model: { provider: 'fixture' as const, model: 'judge-examples' } };
    const examples = { pass: ['I will get a colleague.'], fail: ['No.'] };
    await verify({ ...r, examples: { ...examples, confirmed: false } }, [user('hi'), bot('Hi')], { llm });
    expect(system).not.toContain('colleague');
    await verify({ ...r, examples: { ...examples, confirmed: true } }, [user('hi'), bot('Hello')], { llm });
    expect(system).toContain('I will get a colleague.');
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
