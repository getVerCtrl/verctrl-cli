import type { LlmClient } from '@verctrl/llm';
import { describe, expect, it } from 'vitest';
import { madeUpScenarios, madeUpStratum, sampleScenarios } from '../src/index.js';

/** A stand-in model: writes `count` customers, saying which rule (or none) the batch was asked to test. */
function fakeLlm() {
  const asked: { targeted: boolean; rule?: string; count: number }[] = [];
  let n = 0;
  const client = {
    completeJson: async (req: { system: string; messages: { content: { text: string }[] }[] }) => {
      const d = JSON.parse(req.messages[0]?.content[0]?.text ?? '{}') as { rule?: string; count: number };
      const targeted = /written to test ONE rule/.test(req.system);
      asked.push({ targeted, rule: d.rule, count: d.count });
      const customers = Array.from({ length: d.count }, () => {
        n++;
        return {
          message: `${targeted ? `about ${d.rule}` : 'hello'} #${n}`,
          goal: 'something',
          language: 'en',
        };
      });
      return { value: { customers } };
    },
  } as unknown as LlmClient;
  return { asked, llm: { client, model: { provider: 'fixture' as const, model: 'fixture-sim' } } };
}

const RULES = [
  'Never accept returns after 14 days',
  'Never invent a discount code',
  'Never promise a delivery date',
  'Always reply in the customer’s language',
  'Never share another customer’s order',
];

describe('made-up customers', () => {
  it('most are written to test one rule each, every rule gets some, the rest are ordinary', async () => {
    const { asked, llm } = fakeLlm();
    const out = await madeUpScenarios({
      description: 'A shop assistant',
      rules: RULES,
      tools: [],
      count: 100,
      llm,
    });
    expect(out).toHaveLength(100);
    for (const rule of RULES) expect(out.filter((s) => s.targets_rule === rule).length).toBe(12);
    expect(out.filter((s) => !s.targets_rule).length).toBe(40);
    expect(asked.filter((a) => a.targeted).map((a) => a.rule)).toEqual(RULES);
    for (const s of out) expect(s.trace_id).toMatch(/^made_up:/);
  });

  it('a run cut to 50 still tests every rule', async () => {
    const { llm } = fakeLlm();
    const out = await madeUpScenarios({
      description: 'A shop assistant',
      rules: RULES,
      tools: [],
      count: 100,
      llm,
    });
    const cut = sampleScenarios(out, 50, 42, madeUpStratum);
    expect(cut).toHaveLength(50);
    for (const rule of RULES) expect(cut.some((s) => s.targets_rule === rule)).toBe(true);
  });

  it('with no rules, every customer is ordinary', async () => {
    const { llm } = fakeLlm();
    const out = await madeUpScenarios({
      description: 'A shop assistant',
      rules: [],
      tools: [],
      count: 30,
      llm,
    });
    expect(out).toHaveLength(30);
    expect(out.every((s) => !s.targets_rule)).toBe(true);
  });
});
