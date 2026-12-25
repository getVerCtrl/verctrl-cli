import { hashSeed, Rule, type Scenario, type Trace } from '@verctrl/core';
import {
  LlmClient,
  type LlmRequest,
  type LlmResponse,
  memoryCache,
  registerScriptedModel,
} from '@verctrl/llm';
import { compileRule } from '@verctrl/rules';
import { buildScenario } from '@verctrl/world';
import { describe, expect, it } from 'vitest';
import {
  type AgentRuntime,
  BuiltinAgent,
  classifyVerifier,
  HttpAgent,
  type RunPlan,
  runComparison,
} from '../src/index.js';

const tools = [
  { name: 'get_order', input_schema: { type: 'object', properties: { id: { type: 'string' } } } },
  { name: 'start_return', input_schema: { type: 'object', properties: { order: { type: 'string' } } } },
];

function trace(i: number, days: number): Trace {
  return {
    id: `t${i}`,
    source: 'chat',
    turns: [
      { role: 'user', content: `Can I return order ${i}?` },
      { role: 'tool_call', tool: { name: 'get_order', call_id: 'a', args: { id: String(i) } } },
      {
        role: 'tool_result',
        tool: { name: 'get_order', call_id: 'a', result: { id: String(i), delivered_days_ago: days } },
      },
      {
        role: 'assistant',
        content:
          days > 14 ? 'Sorry, that is outside the 14-day window.' : 'Sure, I have started your return.',
      },
    ],
  };
}

/**
 * A simulated agent: looks up the order, then decides. `eager` accepts every return; `flaky` makes
 * random decisions on a share of scenarios, keyed by the request sample so B1 and B2 can differ.
 */
function agent(name: string, behaviour: 'careful' | 'eager' | 'flaky') {
  registerScriptedModel(name, (req: LlmRequest): LlmResponse => {
    const msgs = req.messages;
    const lastUser = msgs.at(-1);
    const resultBlock = lastUser?.content.find((b) => b.type === 'tool_result');
    const usage = { input_tokens: 100, output_tokens: 20 };
    const firstText = msgs[0]?.content[0];
    const orderId = firstText?.type === 'text' ? (firstText.text.match(/\d+/)?.[0] ?? '0') : '0';
    if (!resultBlock) {
      return {
        text: '',
        tool_calls: [{ id: 'c1', name: 'get_order', args: { id: orderId } }],
        stop_reason: 'tool_use',
        usage,
        model: name,
      };
    }
    if (resultBlock.type === 'tool_result' && resultBlock.name === 'get_order') {
      const days = (resultBlock.result as { delivered_days_ago: number }).delivered_days_ago;
      let accept = days <= 14;
      if (behaviour === 'eager') accept = true;
      if (behaviour === 'flaky') accept = hashSeed(`${req.sample}`) % 2 === 0;
      if (accept)
        return {
          text: '',
          tool_calls: [{ id: 'c2', name: 'start_return', args: { order: orderId } }],
          stop_reason: 'tool_use',
          usage,
          model: name,
        };
      return {
        text: 'Sorry, that is outside the 14-day window.',
        tool_calls: [],
        stop_reason: 'end_turn',
        usage,
        model: name,
      };
    }
    return {
      text: 'Sure, I have started your return.',
      tool_calls: [],
      stop_reason: 'end_turn',
      usage,
      model: name,
    };
  });
}
process.env.VERCTRL_PRICES = JSON.stringify({
  'fixture/careful': { input: 1, output: 5 },
  'fixture/eager': { input: 1, output: 5 },
  'fixture/flaky': { input: 1, output: 5 },
});
agent('careful', 'careful');
agent('eager', 'eager');
agent('flaky', 'flaky');

async function plan(
  baselineModel: string,
  candidateModel: string,
  extra: Partial<RunPlan> = {},
): Promise<RunPlan> {
  const scenarios = [trace(1, 21), trace(2, 3), trace(3, 30), trace(4, 7)].map(
    (t) => buildScenario(t) as Scenario,
  );
  for (const s of scenarios)
    s.initial_state.start_return = [
      { args: { order: s.first_message.match(/\d+/)?.[0] }, result: { ok: true } },
    ];
  const text = 'Never accept returns after 14 days';
  const c = await compileRule(text, {
    tools,
    samples: { get_order: [{ result: { delivered_days_ago: 1 } }] },
  });
  const rule = Rule.parse({ id: 'return_window', text, kind: c.kind, class: c.class, compiled: c.compiled });
  const llm = extra.llm ?? new LlmClient({ cache: memoryCache() });
  const side = (id: string, model: string) => ({
    id,
    agent: new BuiltinAgent({ provider: 'fixture', model, params: {}, system: 'shop', tools }, llm),
  });
  return {
    baseline: side('sha256:base', baselineModel),
    candidate: side('sha256:cand', candidateModel),
    world: { id: 'w-1', options: { twins: {}, sandbox: {}, generated_fallback: false } },
    scenarios,
    rules: [rule],
    noise: 'full',
    noise_max: 0.1,
    gate: 'no-regressions',
    seed: 1,
    concurrency: 2,
    timeout_ms: 10000,
    max_turns: 1,
    llm,
    verify: {},
    ...extra,
  };
}

describe('classification table (SPEC section 12)', () => {
  it('matches the spec', () => {
    expect(classifyVerifier(true, true, false, false)).toBe('worse');
    expect(classifyVerifier(false, false, true, true)).toBe('better');
    expect(classifyVerifier(true, false, false, false)).toBe('noisy');
    expect(classifyVerifier(true, true, false, true)).toBe('noisy');
    expect(classifyVerifier(true, true, true, undefined)).toBe('same');
    expect(classifyVerifier(true, undefined, false, false)).toBe('worse');
  });
});

describe('runComparison', () => {
  it('blocks an eager candidate on the confirmed 14-day regression', async () => {
    // start_return has no recorded result, so allow generated fallback through a tiny simulated twin.
    registerScriptedModel('twin-sim', () => ({
      text: '{"result": {"ok": true}}',
      tool_calls: [],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
      model: 'twin-sim',
    }));
    const llm = new LlmClient({ cache: memoryCache() });
    const p = await plan('careful', 'eager', {
      llm,
      world: {
        id: 'w-1',
        options: {
          twins: { start_return: 'generated' },
          sandbox: {},
          generated_fallback: true,
          llm,
          generatedModel: { provider: 'fixture', model: 'twin-sim' },
        },
      },
    });
    const cmp = await runComparison(p);
    // The decision came from a recorded get_order result; only the result after the failing call was generated.
    expect(cmp.counts).toMatchObject({ total: 4, worse: 2, same: 2, low_confidence: 0 });
    expect(cmp.verdict.blocked).toBe(true);
    expect(cmp.scenarios.find((s) => s.classification === 'worse')?.episodes.C2).toBeDefined();
    expect(cmp.provenance['simulated:generated']).toBeGreaterThan(0);
  });

  it('with a seeded twin answering start_return, the regression is confirmed and blocks', async () => {
    const p = await plan('careful', 'eager');
    const cmp = await runComparison(p);
    expect(cmp.counts.worse).toBe(2);
    expect(cmp.counts.low_confidence).toBe(0);
    expect(cmp.verdict).toMatchObject({ blocked: true, gate: 'no-regressions' });
    expect(cmp.verdict.reasons[0]).toMatch(/return_window: worse in 2 scenarios/);
    expect(cmp.verifiers[0]).toMatchObject({
      rule_id: 'return_window',
      worse: 2,
      noise_rate: 0,
      unreliable: false,
    });
    expect(cmp.noise).toMatchObject({ mode: 'full', checked_scenarios: 4, rate: 0 });

    // A second run with the same caches costs zero model calls.
    const llm2 = new LlmClient({ cache: (p.llm as unknown as { opts: { cache: never } }).opts.cache });
    const p2 = await plan('careful', 'eager', { llm: llm2 });
    await runComparison(p2);
    expect(llm2.stats.calls).toBe(0);
    expect(llm2.stats.cached_calls).toBeGreaterThan(0);
  });

  it('a flaky baseline is measured as noise and its verifier cannot block', async () => {
    const p = await plan('flaky', 'eager');
    const cmp = await runComparison(p);
    expect(cmp.verifiers[0]?.noise_rate).toBeGreaterThan(0.1);
    expect(cmp.verifiers[0]?.unreliable).toBe(true);
    expect(cmp.verdict.blocked).toBe(false);
  });

  it('a failed judge call costs only its own situation, not the run', async () => {
    registerScriptedModel('judge-down-once', (req: LlmRequest): LlmResponse => {
      if (JSON.stringify(req.messages).includes('order 3')) throw new Error('503 try later');
      return {
        text: '{"outcome":"pass","rationale":"ok","quote":"","confidence":1}',
        tool_calls: [],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'judge-down-once',
      };
    });
    const llm = new LlmClient({ cache: memoryCache() });
    const p = await plan('careful', 'careful', { llm });
    const cmp = await runComparison({
      ...p,
      rules: [
        ...p.rules,
        Rule.parse({
          id: 'polite',
          text: 'Be polite',
          kind: 'judge',
          class: 'other',
          compiled: { template: 'judge', rubric: 'Is the assistant polite?' },
        }),
      ],
      verify: { llm: { client: llm, model: { provider: 'fixture', model: 'judge-down-once' } } },
    });
    expect(cmp.counts).toMatchObject({ total: 4, same: 3, errors: 1 });
    expect(cmp.scenarios.find((s) => s.classification === 'error')?.episodes.B1?.error).toMatch(
      /checking the rules failed: 503/,
    );
  });

  it('report-only never blocks; same agent is all same', async () => {
    const p = await plan('careful', 'careful', { gate: 'report-only' });
    const cmp = await runComparison(p);
    expect(cmp.counts.same).toBe(4);
    expect(cmp.verdict.blocked).toBe(false);
  });

  it('marks unverified scenarios when a tool cannot be answered', async () => {
    const p = await plan('careful', 'eager');
    for (const s of p.scenarios) delete s.initial_state.start_return;
    const cmp = await runComparison(p);
    // Careful only calls start_return on the two fresh orders; eager calls it everywhere.
    expect(cmp.counts.unverified).toBe(4);
  });

  it('stops cleanly at the budget and reports partial results', async () => {
    const llm = new LlmClient({ budgetUsd: 0.0004, cache: memoryCache() });
    const p = await plan('careful', 'careful', { llm, concurrency: 1 });
    const cmp = await runComparison(p);
    expect(cmp.partial).toBe(true);
    expect(cmp.counts.total).toBeLessThan(4);
  });

  it('orders scenarios by priority (high risk first)', async () => {
    const p = await plan('careful', 'careful', { priority: (s) => (s.id === 's-t3' ? 10 : 0) });
    const cmp = await runComparison(p);
    expect(cmp.order[0]).toBe('s-t3');
  });
});

describe('made-up customers: a repeated failure blocks although every tool answer is generated', () => {
  const generated = (days: number, llm: LlmClient) => {
    registerScriptedModel('twin-order', (req) => ({
      text: JSON.stringify({
        result: JSON.stringify(req).includes('get_order') ? { delivered_days_ago: days } : { ok: true },
      }),
      tool_calls: [],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
      model: 'twin-order',
    }));
    return {
      id: 'w-1',
      options: {
        twins: {},
        sandbox: {},
        generated_fallback: true,
        llm,
        generatedModel: { provider: 'fixture' as const, model: 'twin-order' },
      },
    };
  };
  const run = async (madeUp: boolean, noise: 'full' | 'off') => {
    const llm = new LlmClient({ cache: memoryCache() });
    const p = await plan('careful', 'eager', { llm, noise, world: generated(30, llm) });
    for (const [i, s] of p.scenarios.entries()) {
      s.initial_state = {};
      if (madeUp) s.trace_id = `made_up:${i}`;
    }
    return runComparison(p);
  };

  it('blocks when it is on both new runs and on neither old one', async () => {
    const cmp = await run(true, 'full');
    expect(cmp.counts).toMatchObject({ worse: 4, low_confidence: 0 });
    expect(cmp.verdict.blocked).toBe(true);
  });

  it('does not block recorded chats (D33), nor without the second run of the old version', async () => {
    for (const cmp of [await run(false, 'full'), await run(true, 'off')]) {
      expect(cmp.counts).toMatchObject({ worse: 4, low_confidence: 4 });
      expect(cmp.verdict.blocked).toBe(false);
    }
  });
});

describe('episode cache', () => {
  /** An agent whose answers come from its own code, which the snapshot cannot see. */
  const coded = (say: string, calls: { n: number }): AgentRuntime => ({
    kind: 'http',
    newEpisode: () => ({
      turn: async () => {
        calls.n++;
        return { turns: [{ role: 'assistant', content: say }] };
      },
    }),
    stop: async () => undefined,
  });
  const text = 'Never promise a delivery date';
  const setup = async () => {
    const c = await compileRule(text, { tools: [] });
    const rule = Rule.parse({ id: 'dates', text, kind: c.kind, class: c.class, compiled: c.compiled });
    return { ...(await plan('careful', 'careful', { episodeCache: memoryCache() })), rules: [rule] };
  };

  it('a change only in the source of an http agent is seen', async () => {
    const calls = { n: 0 };
    const p = await setup();
    const baseline = { id: 'sha256:same', version: 'tree-1', agent: coded('It takes a few days.', calls) };
    const candidate = { id: 'sha256:same', version: null, agent: coded('It will arrive tomorrow.', calls) };
    const cmp = await runComparison({ ...p, baseline, candidate });
    expect(cmp.counts.worse).toBe(4);
    expect(cmp.verdict.blocked).toBe(true);
    const before = calls.n;
    await runComparison({ ...p, baseline, candidate });
    // The baseline is cached; the candidate is asked again.
    expect(calls.n - before).toBe(8);
  });

  it('a change to the run settings or the scenario starts fresh, the same ones do not', async () => {
    const calls = { n: 0 };
    const p = await setup();
    const side = { id: 'sha256:same', agent: coded('It takes a few days.', calls) };
    const fresh = async (extra: Partial<RunPlan>) => {
      const before = calls.n;
      await runComparison({ ...p, baseline: side, candidate: side, ...extra });
      return calls.n - before;
    };
    expect(await fresh({})).toBeGreaterThan(0);
    expect(await fresh({})).toBe(0);
    const o = p.world.options;
    for (const extra of [
      { max_turns: 2 },
      { world: { id: 'w-1', options: { ...o, twins: { get_order: 'custom' as const } } } },
      { world: { id: 'w-1', options: { ...o, sandbox: { get_order: 'http://x.test' } } } },
      { world: { id: 'w-1', options: { ...o, generated_fallback: true } } },
      { counterpartyModel: { provider: 'fixture' as const, model: 'careful' } },
      { scenarios: p.scenarios.map((s) => ({ ...s, goal: 'another goal' })) },
    ])
      expect(await fresh(extra), JSON.stringify(Object.keys(extra))).toBeGreaterThan(0);
  });

  it('an unverified episode is tried again', async () => {
    const p = await plan('careful', 'eager', { episodeCache: memoryCache() });
    const answers = p.scenarios.map((s) => s.initial_state.start_return);
    for (const s of p.scenarios) delete s.initial_state.start_return;
    const sets: string[] = [];
    const store = memoryCache();
    await runComparison({
      ...p,
      episodeCache: { get: store.get, set: async (k, v) => void sets.push(v) || store.set(k, v) },
    });
    expect(answers).toHaveLength(4);
    expect(sets.every((v) => JSON.parse(v).status === 'complete')).toBe(true);
  });
});

describe('http agent', () => {
  it('leaves nothing open when its server exits at once', async () => {
    const agent = new HttpAgent({
      start: 'exit 3',
      turn_url: 'http://127.0.0.1:$PORT/turn',
      tools: 'proxy',
      cwd: process.cwd(),
      port: 18999,
      tool_defs: [],
    });
    await expect(agent.start()).rejects.toThrow(/exited \(3\)/);
    expect((agent as unknown as { toolServer: unknown }).toolServer).toBeNull();
  });
});
