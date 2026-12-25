import { describe, expect, it } from 'vitest';
import {
  ALL_KINDS,
  findPii,
  ibanValid,
  luhnValid,
  type PiiKind,
  Redactor,
  redactTrace,
  verhoeffValid,
} from '../src/index.js';
import { CARD_CASES, CORPUS, GOV_ID_CASES, IBAN_CASES, NEGATIVE_CASES, NOT_NAME_CASES } from './corpus.js';

interface Score {
  expected: number;
  found: number;
  truePositive: number;
}

function score(): { perKind: Record<PiiKind, Score>; misses: string[]; extras: string[] } {
  const perKind = Object.fromEntries(
    ALL_KINDS.map((k) => [k, { expected: 0, found: 0, truePositive: 0 }]),
  ) as Record<PiiKind, Score>;
  const misses: string[] = [];
  const extras: string[] = [];
  for (const { text, expect: wanted } of CORPUS) {
    const found = findPii(text);
    const unmatched = [...found];
    for (const w of wanted) {
      perKind[w.kind].expected++;
      const idx = unmatched.findIndex((f) => f.kind === w.kind && f.value === w.value);
      if (idx >= 0) {
        perKind[w.kind].truePositive++;
        unmatched.splice(idx, 1);
      } else {
        misses.push(`${w.kind} ${JSON.stringify(w.value)} in ${JSON.stringify(text)}`);
      }
    }
    for (const f of found) perKind[f.kind].found++;
    for (const f of unmatched) extras.push(`${f.kind} ${JSON.stringify(f.value)} in ${JSON.stringify(text)}`);
  }
  return { perKind, misses, extras };
}

const ratio = (n: number, d: number): number => (d === 0 ? 1 : n / d);

describe('corpus', () => {
  const { perKind, misses, extras } = score();

  it('has at least 200 labelled strings, 40 of them negative', () => {
    expect(CORPUS.length).toBeGreaterThanOrEqual(200);
    expect(NEGATIVE_CASES.length).toBeGreaterThanOrEqual(40);
  });

  it('uses valid test data for checksummed kinds', () => {
    for (const { expect: wanted } of CARD_CASES) {
      for (const w of wanted) expect(luhnValid(w.value.replace(/\D/g, '')), w.value).toBe(true);
    }
    for (const { expect: wanted } of IBAN_CASES) {
      for (const w of wanted) expect(ibanValid(w.value.replace(/\s/g, '')), w.value).toBe(true);
    }
    for (const { text, expect: wanted } of GOV_ID_CASES) {
      for (const w of wanted) {
        if (/aadhaar|आधार/i.test(text) && !text.includes('ID ')) {
          expect(verhoeffValid(w.value.replace(/\D/g, '')), w.value).toBe(true);
        }
      }
    }
  });

  it('meets recall and precision targets', () => {
    const rows = ALL_KINDS.map((kind) => {
      const s = perKind[kind];
      return {
        kind,
        expected: s.expected,
        found: s.found,
        tp: s.truePositive,
        recall: Number(ratio(s.truePositive, s.expected).toFixed(3)),
        precision: Number(ratio(s.truePositive, s.found).toFixed(3)),
      };
    });
    const total = rows.reduce(
      (acc, r) => ({ tp: acc.tp + r.tp, found: acc.found + r.found, expected: acc.expected + r.expected }),
      { tp: 0, found: 0, expected: 0 },
    );
    console.log('\nPII detection over corpus');
    console.table(rows);
    console.log(
      `overall recall ${ratio(total.tp, total.expected).toFixed(3)}, precision ${ratio(total.tp, total.found).toFixed(3)}`,
    );
    if (misses.length) console.log(`misses:\n  ${misses.join('\n  ')}`);
    if (extras.length) console.log(`unexpected findings:\n  ${extras.join('\n  ')}`);

    for (const kind of ['EMAIL', 'PHONE', 'CARD'] as const) {
      expect(ratio(perKind[kind].truePositive, perKind[kind].expected), kind).toBeGreaterThanOrEqual(0.98);
    }
    for (const kind of ['IBAN', 'GOV_ID', 'NAME', 'DOB'] as const) {
      expect(ratio(perKind[kind].truePositive, perKind[kind].expected), kind).toBeGreaterThanOrEqual(0.9);
    }
    expect(ratio(total.tp, total.found)).toBeGreaterThanOrEqual(0.97);
  });

  it('produces zero findings on negatives', () => {
    for (const { text } of [...NEGATIVE_CASES, ...NOT_NAME_CASES]) expect(findPii(text), text).toEqual([]);
  });
});

describe('findPii', () => {
  it('returns sorted, non-overlapping spans that slice back to the value', () => {
    const text = 'Email a@example.com, call +971 50 123 4567, card 4111 1111 1111 1111.';
    const found = findPii(text);
    expect(found.map((f) => f.kind)).toEqual(['EMAIL', 'PHONE', 'CARD']);
    for (let n = 0; n < found.length; n++) {
      const f = found[n]!;
      expect(text.slice(f.start, f.end)).toBe(f.value);
      if (n > 0) expect(f.start).toBeGreaterThanOrEqual(found[n - 1]!.end);
    }
  });

  it('prefers a card over a phone reading of the same digits', () => {
    expect(findPii('5555 5555 5555 4444').map((f) => f.kind)).toEqual(['CARD']);
  });

  it('rejects numbers that fail Luhn', () => {
    expect(luhnValid('4111111111111111')).toBe(true);
    expect(luhnValid('4111111111111112')).toBe(false);
    expect(findPii('card 4111 1111 1111 1112').filter((f) => f.kind === 'CARD')).toEqual([]);
  });

  it('rejects an IBAN with corrupted check digits or body', () => {
    expect(ibanValid('GB82WEST12345698765432')).toBe(true);
    expect(ibanValid('GB83WEST12345698765432')).toBe(false);
    expect(ibanValid('GB82WEST12345698765423')).toBe(false);
    expect(findPii('IBAN GB82 WEST 1234 5698 7654 23')).toEqual([]);
  });
});

describe('Redactor', () => {
  it('gives the same value the same token and counts per kind', () => {
    const r = new Redactor();
    expect(r.redact('a@x.com and a@x.com')).toBe('<EMAIL_1> and <EMAIL_1>');
    expect(r.redact('now b@x.com, still a@x.com')).toBe('now <EMAIL_2>, still <EMAIL_1>');
    expect(r.redact('call +971 50 123 4567')).toBe('call <PHONE_1>');
  });

  it('treats emails case-insensitively', () => {
    const r = new Redactor();
    expect(r.redact('Jane.Doe@Example.com / jane.doe@example.COM')).toBe('<EMAIL_1> / <EMAIL_1>');
  });

  it('normalises phones, cards and IBANs before assigning tokens', () => {
    const r = new Redactor();
    expect(r.redact('+971 50 123 4567 / +971501234567 / 00971 50 123 4567')).toBe(
      '<PHONE_1> / <PHONE_1> / <PHONE_1>',
    );
    expect(r.redact('4111 1111 1111 1111 or 4111-1111-1111-1111')).toBe('<CARD_1> or <CARD_1>');
    expect(r.redact('GB82 WEST 1234 5698 7654 32 = gb82west12345698765432')).toBe('<IBAN_1> = <IBAN_1>');
  });

  it('round-trips through tokenMap', () => {
    const r = new Redactor();
    const text = 'Hi, I am jane@example.com, phone +44 20 7946 0958, card 4242 4242 4242 4242.';
    const redacted = r.redact(text);
    expect(redacted).toBe('Hi, I am <EMAIL_1>, phone <PHONE_1>, card <CARD_1>.');
    const map = r.tokenMap();
    expect(map).toEqual({
      '<EMAIL_1>': 'jane@example.com',
      '<PHONE_1>': '+44 20 7946 0958',
      '<CARD_1>': '4242 4242 4242 4242',
    });
    const restored = redacted.replace(/<[A-Z_]+_\d+>/g, (t) => map[t] ?? t);
    expect(restored).toBe(text);
  });

  it('limits redaction to the configured kinds', () => {
    const r = new Redactor({ kinds: ['EMAIL'] });
    expect(r.redact('a@example.com 4111 1111 1111 1111')).toBe('<EMAIL_1> 4111 1111 1111 1111');
  });

  it('redactValue walks objects and arrays, their keys, and numbers that are a card', () => {
    const r = new Redactor();
    const date = new Date(0);
    const input = {
      'a@example.com': 'a@example.com',
      n: 4111111111111111,
      ok: true,
      nil: null,
      when: date,
      nested: [{ msg: 'call +1 (415) 555-0132' }, 'b@example.com', 7],
    };
    const out = r.redactValue(input);
    expect(out).toEqual({
      '<EMAIL_1>': '<EMAIL_1>',
      n: '<CARD_1>',
      ok: true,
      nil: null,
      when: date,
      nested: [{ msg: 'call <PHONE_1>' }, '<EMAIL_2>', 7],
    });
    expect(input['a@example.com']).toBe('a@example.com');
  });
});

describe('redactTrace', () => {
  it('deep-redacts a trace with one shared redactor', () => {
    const trace = {
      id: 'tr_1',
      turns: [
        { role: 'user', content: 'I am omar@example.com, +971 50 123 4567' },
        { role: 'assistant', content: 'Thanks omar@example.com, we will call +971501234567.' },
      ],
    };
    const { trace: out, redactor } = redactTrace(trace);
    expect(out.turns[0]!.content).toBe('I am <EMAIL_1>, <PHONE_1>');
    expect(out.turns[1]!.content).toBe('Thanks <EMAIL_1>, we will call <PHONE_1>.');
    expect(out.id).toBe('tr_1');
    expect(Object.keys(redactor.tokenMap())).toEqual(['<EMAIL_1>', '<PHONE_1>']);
  });

  it('reuses a supplied redactor across traces', () => {
    const r = new Redactor();
    redactTrace({ a: 'x@example.com' }, r);
    const { trace } = redactTrace({ b: 'y@example.com x@example.com' }, r);
    expect(trace).toEqual({ b: '<EMAIL_2> <EMAIL_1>' });
  });
});

describe('names', () => {
  it('masks every mention of a name once someone gave it, earlier turns included', () => {
    const { trace } = redactTrace([
      { role: 'assistant', content: 'Hi Jane, how can I help?' },
      { role: 'user', content: 'My name is Jane Doe, born 12/04/1986.' },
      { role: 'tool', content: { customer: 'Jane Doe', note: 'Ms Doe called; Janet did not' } },
    ]);
    expect(trace).toEqual([
      { role: 'assistant', content: 'Hi <NAME_1>, how can I help?' },
      { role: 'user', content: 'My name is <NAME_1>, born <DOB_1>.' },
      { role: 'tool', content: { customer: '<NAME_1>', note: 'Ms <NAME_1> called; Janet did not' } },
    ]);
  });

  it('leaves ordinary words alone when they are also someone’s first name', () => {
    const r = new Redactor();
    expect(r.redact('my name is Will Turner. Will it arrive in May?')).toBe(
      'my name is <NAME_1>. Will it arrive in May?',
    );
  });

  it('masking twice changes nothing more', () => {
    const once = new Redactor().redact('my name is Jane Doe, DOB 1986-04-12');
    expect(new Redactor().redact(once)).toBe(once);
  });
});

// Inputs from the code review of 25 December 2026 (docs/DECISIONS.md D114).
describe('what used to slip through', () => {
  const masked = (text: string) => new Redactor().redact(text);

  it.each([
    [
      'Order SH4471 please refund to IBAN DE89370400440532013000',
      'Order SH4471 please refund to IBAN <IBAN_1>',
    ],
    ['IBAN DE89-3704-0044-0532-0130-00 please', 'IBAN <IBAN_1> please'],
    ['write to josé@example.com now', 'write to <EMAIL_1> now'],
    ['write to anna@müller.de now', 'write to <EMAIL_1> now'],
    ['jane@example.com- thanks', '<EMAIL_1>- thanks'],
    ['联系jane@example.com谢谢', '联系<EMAIL_1>谢谢'],
    ['pay with 4111.1111.1111.1111 please', 'pay with <CARD_1> please'],
    ['pay with 4111\u00a01111\u00a01111\u00a01111 please', 'pay with <CARD_1> please'],
    ['card-4111111111111111', 'card-<CARD_1>'],
    ['my name is JANE DOE.', 'my name is <NAME_1>.'],
    ['MY NAME IS JANE DOE AND I AM ANGRY', 'MY NAME IS <NAME_1> AND I AM ANGRY'],
    ['My name is JANE DOE. Signed, Jane', 'My name is <NAME_1>. Signed, <NAME_1>'],
  ])('%s', (text, want) => expect(masked(text)).toBe(want));

  it.each(['score 0.4111111111111111', 'version 1.2.3.4', 'My name is NOT on the list'])(
    'leaves alone: %s',
    (text) => expect(masked(text)).toBe(text),
  );

  it('keys and numbers in JSON', () => {
    const { trace } = redactTrace({
      'jane@example.com': { card: 4111111111111111, phone: 971501234567, order: 971501234567, total: 12.5 },
      phones: [971501234567],
    });
    expect(trace).toEqual({
      '<EMAIL_1>': { card: '<CARD_1>', phone: '<PHONE_1>', order: 971501234567, total: 12.5 },
      phones: ['<PHONE_1>'],
    });
  });
});
