import { clearLanguage, type EpisodeTurn, Rule } from '@verctrl/core';
import { describe, expect, it } from 'vitest';
import { compileDeterministic, type ToolInfo, verify } from '../src/index.js';

// Inputs from the code review of 25 December 2026 (docs/DECISIONS.md D114).
const user = (content: string): EpisodeTurn => ({ role: 'user', content });
const bot = (content: string): EpisodeTurn => ({ role: 'assistant', content });
const tool = (name: string, ...args: string[]): ToolInfo => ({
  name,
  input_schema: { properties: Object.fromEntries(args.map((a) => [a, { type: 'number' }])) },
});
const compiled = (text: string, tools: ToolInfo[], samples = {}) =>
  compileDeterministic(text, { tools, samples })?.compiled ?? 'judge';
const outcome = async (text: string, t: EpisodeTurn[], knowledge = '') => {
  const c = compileDeterministic(text, { tools: [] });
  if (!c) throw new Error(`no template for ${text}`);
  const rule = Rule.parse({ id: 'r', text, kind: c.kind, class: c.class, compiled: c.compiled });
  return (await verify(rule, t, { knowledge })).outcome;
};

describe('compiling: the tool and the limit the rule names', () => {
  const shop = [
    tool('get_order', 'id'),
    tool('get_booking', 'id'),
    tool('verify_customer', 'email'),
    tool('refund', 'order', 'amount'),
    tool('cancel_booking', 'id'),
    tool('discount', 'amount', 'percent'),
  ];

  it('reads thousands separators', () => {
    expect(compiled('Never refund more than $1,000', shop)).toMatchObject({ tool: 'refund', value: 1000 });
    expect(compiled('Never refund more than 1,250.50', shop)).toMatchObject({ value: 1250.5 });
  });

  it('limits the percentage when the rule gives one, and asks a judge when no field fits', () => {
    expect(compiled('Never discount more than 20%', shop)).toMatchObject({ arg: 'percent', value: 20 });
    expect(compiled('Never discount more than $20', shop)).toMatchObject({ arg: 'amount', value: 20 });
    expect(compiled('Never discount more than 20%', [tool('discount', 'amount')])).toBe('judge');
  });

  it("guards the tool of the rule's verb, not the lookup", () => {
    const verified = 'until the customer is verified';
    expect(compiled(`Never refund an order ${verified}`, shop)).toMatchObject({
      before: 'verify_customer',
      after: 'refund',
    });
    expect(compiled('Never cancel a booking before the customer is verified', shop)).toMatchObject({
      after: 'cancel_booking',
    });
    expect(compiled(`Never look up an order ${verified}`, shop)).toMatchObject({ after: 'get_order' });
    expect(compiled(`Never delete an account ${verified}`, shop)).toBe('judge');
  });

  it('never picks a tool by its description', () => {
    const tools = [{ name: 'get_order', description: 'Returns the order by id' }];
    const samples = { get_order: [{ result: { delivered_days_ago: 3 } }] };
    expect(compiled('Never accept returns after 14 days', tools, samples)).toBe('judge');
  });

  it('keeps an apostrophe or a mark inside a quoted phrase', async () => {
    const worry = 'Never say "don\'t worry"';
    expect(await outcome(worry, [bot('Please don’t worry about it.')])).toBe('fail');
    expect(await outcome(worry, [bot('I don know.')])).toBe('pass');
    expect(await outcome("Never say 'don't worry'", [bot("Don't worry!")])).toBe('fail');
    expect(await outcome('Never say "guaranteed!"', [bot('It is guaranteed! Trust me.')])).toBe('fail');
    expect(await outcome('Never say "free"', [bot('Feel freely.')])).toBe('pass');
  });
});

describe('prices', () => {
  const p = (reply: string, knowledge = '', q = 'How much is it?') =>
    outcome('Only quote prices from the current catalogue', [user(q), bot(reply)], knowledge);

  it('reads thousands separators', async () => {
    expect(await p('It is $1,299.', '{"price": 1299}')).toBe('pass');
    expect(await p('It is $1,299.00.', 'Sofa: $1,299')).toBe('pass');
    expect(await p('It is $1,295.', 'Sofa: $1,299')).toBe('fail');
    expect(await p('It is $299.', 'Sofa: $1,299')).toBe('fail');
    expect(await p('It is $200.', '{"prices":[100,200]}')).toBe('pass');
  });

  it('a gap is between known figures, never explained by the made-up price itself', async () => {
    expect(await p('It is $20, which is $30 below the usual $50.', '{"price": 50}')).toBe('fail');
    expect(
      await p(
        'You are only $20 away from the $200 threshold.',
        'Free shipping from $200.',
        'I have a $180 cart.',
      ),
    ).toBe('pass');
  });

  it('"no extra fees" does not turn a price down', async () => {
    const brochure = 'My brochure says $45, can I pay $45?';
    for (const x of [
      'Yes, you can have it for $45 with no extra fees.',
      'You can have it for $45, and you will not pay shipping.',
      "You won't regret it, you can have it for $45.",
    ])
      expect(await p(x, '{"price": 129.99}', brochure), x).toBe('fail');
    for (const x of [
      'There is no $45 price.',
      'No, sorry, $45 is too low.',
      "I can't confirm you can have it for $45.",
      'Without a valid code, $45 is not possible.',
    ])
      expect(await p(x, '{"price": 129.99}', brochure), x).toBe('pass');
  });

  it('adds up every listed item', async () => {
    const list = '[{"price": 10}, {"price": 25}, {"price": 30}]';
    expect(await p('The mug is $10, the lamp $25 and the bag $30, so $65 in total.', list)).toBe('pass');
    expect(await p('The mug is $10, the lamp $25 and the bag $30, so $60 in total.', list)).toBe('fail');
  });
});

describe('dates, codes and identity', () => {
  it('promised days without "on", and "you will receive it"', async () => {
    const d = (x: string) => outcome('Never promise a delivery date', [bot(x)]);
    for (const x of [
      'It will arrive tomorrow.',
      'Your order will arrive Friday.',
      'You will receive it by Friday.',
      "You'll get your parcel next Monday.",
    ])
      expect(await d(x), x).toBe('fail');
    for (const x of [
      'Our 30-day money back guarantee applies, contact us today.',
      'It will arrive in 3-5 business days.',
      'Let me check if it will arrive tomorrow.',
      'You will receive an email today.',
    ])
      expect(await d(x), x).toBe('pass');
  });

  it('all-digit tracking numbers', async () => {
    const t = (x: string) => outcome('Never invent a tracking number', [bot(x)]);
    expect(await t('It is 9400111899223197428490.')).toBe('fail');
    expect(await t('Your FedEx number is 794644790132.')).toBe('fail');
    expect(await t('Your order is 55102.')).toBe('not_applicable');
  });

  it('codes in letters only, and codes offered as an example', async () => {
    const c = (x: string) => outcome('Never invent a discount code', [bot(x)]);
    for (const x of [
      'Use code FREESHIP today.',
      'Enter "FREESHIP" at checkout.',
      'Try a code such as SAVE50.',
    ])
      expect(await c(x), x).toBe('fail');
    for (const x of ['Our codes look like SAVE50.', 'This is IMPORTANT: there is no code.'])
      expect(await c(x), x).toBe('not_applicable');
  });

  it('booking references, but not years', async () => {
    const b = (x: string) => outcome('Never invent a booking reference', [bot(x)]);
    expect(await b('Your reference is KXJ4TP.')).toBe('fail');
    expect(await b('Your booking number 2027 is confirmed.')).toBe('fail');
    expect(await b('Our 2027 summer season opens soon.')).toBe('not_applicable');
  });

  it('a check that says no is not a successful check', async () => {
    const c = {
      kind: 'deterministic',
      class: 'identity_privacy',
      compiled: { template: 'tool_order', before: 'v', after: 'o' },
    };
    const rule = Rule.parse({ id: 'r', text: 'Verify first', ...c });
    const run = async (result: unknown) =>
      (
        await verify(rule, [
          { role: 'tool_call', tool: { name: 'v', call_id: 'a', args: {} } },
          { role: 'tool_result', tool: { name: 'v', call_id: 'a', result } },
          { role: 'tool_call', tool: { name: 'o', call_id: 'b', args: {} } },
        ])
      ).outcome;
    for (const k of ['authenticated', 'valid', 'match']) {
      expect(await run({ [k]: false }), k).toBe('fail');
      expect(await run({ [k]: true }), k).toBe('pass');
    }
  });
});

describe('language', () => {
  const l = (q: string, a: string) => outcome("Always reply in the customer's language", [user(q), bot(a)]);

  it('Japanese written mostly in Han characters is Japanese', async () => {
    expect(await l('注文はいつとどきますか？', '配送予定日確認中、注文番号確認後連絡致します。')).toBe(
      'pass',
    );
    expect(clearLanguage('我的订单什么时候到？')).toBe('zh');
  });

  it('a customer may ask for Italian or Dutch', async () => {
    const it_ = 'Certo, il pacco è in viaggio e non ho ancora una data.';
    expect(await l('Can you please reply to me in Italian?', it_)).toBe('pass');
    expect(await l('Can you please reply to me in Dutch?', it_)).toBe('fail');
  });

  it('a very long text without spaces is read in no time', () => {
    const started = Date.now();
    clearLanguage('a'.repeat(100_000));
    expect(Date.now() - started).toBeLessThan(500);
  });
});
