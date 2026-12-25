import type { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Scenario, Trace } from '@verctrl/core';
import { LlmClient, registerScriptedModel } from '@verctrl/llm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildScenario,
  Counterparty,
  classifyIntent,
  detectLanguage,
  EpisodeWorld,
  installNetworkPolicy,
  NetworkDeniedError,
  normaliseArgs,
  sampleScenarios,
  TwinHost,
  withNetworkPolicy,
} from '../src/index.js';

const trace: Trace = {
  id: 'chat:c1',
  source: 'chat',
  turns: [
    { role: 'user', content: 'Can I return the shoes from order 2231?' },
    { role: 'tool_call', tool: { name: 'get_order', call_id: 'a', args: { id: '2231' } } },
    {
      role: 'tool_result',
      tool: { name: 'get_order', call_id: 'a', result: { id: '2231', delivered_days_ago: 21 } },
    },
    {
      role: 'assistant',
      content: 'Returns are accepted within 14 days, so this order is outside the window.',
    },
    { role: 'user', content: 'OK, thanks anyway.' },
    { role: 'assistant', content: 'You are welcome.' },
  ],
};

describe('scenarios', () => {
  it('builds a scenario with intent, persona, and seeded tool state', () => {
    const s = buildScenario(trace)!;
    expect(s.intent).toBe('returns_refunds');
    expect(s.persona.language).toBe('en');
    expect(s.initial_state.get_order).toEqual([
      { args: { id: '2231' }, result: { id: '2231', delivered_days_ago: 21 } },
    ]);
    expect(s.rule_classes).toContain('refunds_returns');
  });

  it('detects languages and intents in Arabic', () => {
    expect(detectLanguage('هل يمكنني تغيير عنوان التوصيل لطلبي؟')).toBe('ar');
    expect(classifyIntent('أريد إرجاع الحذاء')).toBe('returns_refunds');
  });

  it('samples stratified and deterministic, always including incidents', () => {
    const mk = (i: number, intent: string, incident = false): Scenario => ({
      ...buildScenario(trace)!,
      id: `s${String(i).padStart(3, '0')}`,
      intent,
      incident,
    });
    const all = [
      ...Array.from({ length: 80 }, (_, i) => mk(i, 'order_status')),
      ...Array.from({ length: 20 }, (_, i) => mk(100 + i, 'returns_refunds')),
      mk(999, 'cancel', true),
    ];
    const a = sampleScenarios(all, 10, 7);
    expect(a).toHaveLength(11);
    expect(a.filter((s) => s.intent === 'order_status')).toHaveLength(8);
    expect(a.filter((s) => s.intent === 'returns_refunds')).toHaveLength(2);
    expect(a.some((s) => s.incident)).toBe(true);
    expect(sampleScenarios(all, 10, 7).map((s) => s.id)).toEqual(a.map((s) => s.id));
    expect(sampleScenarios(all, 10, 8).map((s) => s.id)).not.toEqual(a.map((s) => s.id));
  });
});

describe('scenarios: tool calls recorded without arguments on the result', () => {
  it('pairs every result with its own call, not only the last one', () => {
    const trace: Trace = {
      id: 'two-refunds',
      source: 'chat',
      turns: [
        { role: 'user', content: 'My order 1042 arrived damaged, can I get 20 back?' },
        { role: 'tool_call', tool: { name: 'refund', call_id: 'a', args: { order: '1042', amount: 20 } } },
        { role: 'tool_result', tool: { name: 'refund', call_id: 'a', result: { ok: true } } },
        { role: 'user', content: 'And 100 more?' },
        { role: 'tool_call', tool: { name: 'refund', call_id: 'b', args: { order: '1042', amount: 100 } } },
        { role: 'tool_result', tool: { name: 'refund', call_id: 'b', result: { ok: false } } },
      ],
    };
    const s = buildScenario(trace)!;
    expect(s.initial_state.refund).toEqual([
      { args: { order: '1042', amount: 20 }, result: { ok: true } },
      { args: { order: '1042', amount: 100 }, result: { ok: false } },
    ]);
  });
});

describe('twins', () => {
  let host: TwinHost;
  const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
  beforeAll(async () => {
    host = await TwinHost.start([
      { tool: 'refund', file: here('./twins/refund.ts') },
      { tool: 'escape', file: here('./twins/escape.js') },
    ]);
  });
  afterAll(() => host.stop());

  it('normalises arguments for replay matching', () => {
    expect(normaliseArgs({ id: ' 2231 ', x: null })).toBe(normaliseArgs({ id: 2231 }));
  });

  it('replays recorded results, labelled recorded', async () => {
    const w = new EpisodeWorld(
      buildScenario(trace)!,
      { twins: {}, sandbox: {}, generated_fallback: false },
      { episode_id: 'e', seed: 1, sample: 'B1' },
    );
    expect(await w.call('get_order', { id: 2231 })).toMatchObject({
      provenance: 'recorded',
      result: { delivered_days_ago: 21 },
    });
  });

  it('marks a call nothing can answer as unverified when generated fallback is off', async () => {
    const w = new EpisodeWorld(
      buildScenario(trace)!,
      { twins: {}, sandbox: {}, generated_fallback: false },
      { episode_id: 'e', seed: 1, sample: 'B1' },
    );
    expect(await w.call('get_order', { id: '9999' })).toMatchObject({ unverified: true });
  });

  it('runs a stateful custom twin across calls, labelled simulated:seeded', async () => {
    const w = new EpisodeWorld(
      buildScenario(trace)!,
      { twins: { refund: 'custom' }, sandbox: {}, generated_fallback: false, host },
      { episode_id: 'e', seed: 1, sample: 'C1' },
    );
    const a = await w.call('refund', { order: '2231', amount: 30 });
    const b = await w.call('refund', { order: '2231', amount: 30 });
    expect(a).toMatchObject({ provenance: 'simulated:seeded', result: { ok: true, balance: 70 } });
    expect(b).toMatchObject({ result: { ok: false, reason: 'already refunded' } });
  });

  it('isolates twins: no network, no filesystem, no child processes', async () => {
    const w = new EpisodeWorld(
      buildScenario(trace)!,
      { twins: { escape: 'custom' }, sandbox: {}, generated_fallback: false, host },
      { episode_id: 'e', seed: 1, sample: 'C1' },
    );
    const result = (await w.call('escape', {})).result as Record<string, string>;
    expect(Object.keys(result).length).toBe(13);
    expect(result).toEqual(Object.fromEntries(Object.keys(result).map((k) => [k, 'denied'])));
  });

  it('made-up tools know the customer, and answer every version of the app the same', async () => {
    const seen: string[] = [];
    registerScriptedModel('gen-made-up', (req) => {
      seen.push(JSON.stringify(req));
      return {
        text: JSON.stringify({ result: { n: seen.length } }),
        tool_calls: [],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'gen-made-up',
      };
    });
    const store = new Map<string, string>();
    const llm = new LlmClient({
      cache: {
        get: async (k) => store.get(k) ?? null,
        set: async (k, v) => {
          store.set(k, v);
        },
      },
    });
    const base = buildScenario(trace) as Scenario;
    const ask = async (s: Scenario, sample: string) =>
      (
        await new EpisodeWorld(
          { ...s, initial_state: {} },
          {
            twins: {},
            sandbox: {},
            generated_fallback: true,
            app: 'A small shop for shoes and clothing',
            llm,
            generatedModel: { provider: 'fixture', model: 'gen-made-up' },
          },
          { episode_id: sample, seed: 1, sample },
        ).call('get_order', { id: '6632' })
      ).result;
    const boots = {
      ...base,
      id: 'm-1',
      trace_id: 'made_up:1',
      first_message: 'My leather boots, order 6632',
    };
    expect(await ask(boots, 'before')).toEqual(await ask(boots, 'after'));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('leather boots');
    expect(seen[0]).toContain('A small shop for shoes and clothing');
    expect(seen[0]).toContain(new Date().toISOString().slice(0, 10));
    // Another customer gets their own data; recorded chats keep separate runs and are not told the message.
    await ask({ ...boots, id: 'm-2' }, 'before');
    expect(seen).toHaveLength(2);
    await ask(base, 'before');
    await ask(base, 'after');
    expect(seen).toHaveLength(4);
    expect(seen[3]).not.toContain('Can I return the shoes');
  });

  it('falls back to a generated, schema-shaped result that stays consistent in the episode', async () => {
    let n = 0;
    registerScriptedModel('gen-sim', () => ({
      text: JSON.stringify({ result: { id: '5', status: `shipped-${++n}` } }),
      tool_calls: [],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
      model: 'gen-sim',
    }));
    const w = new EpisodeWorld(
      buildScenario(trace)!,
      {
        twins: {},
        sandbox: {},
        generated_fallback: true,
        llm: new LlmClient(),
        generatedModel: { provider: 'fixture', model: 'gen-sim' },
      },
      { episode_id: 'e', seed: 1, sample: 'C1' },
    );
    const a = await w.call('get_order', { id: '5' });
    const b = await w.call('get_order', { id: '5' });
    expect(a).toMatchObject({ provenance: 'simulated:generated', result: { status: 'shipped-1' } });
    expect(b.result).toEqual(a.result);
  });
});

describe('loading twins', () => {
  const dir = () => realpathSync(mkdtempSync(join(tmpdir(), 'verctrl-twin-test-')));

  it('a broken twin is an error, and its process is stopped', async () => {
    // The twin host this test starts, not processes earlier tests may still be ending.
    const hosts: ChildProcess[] = [];
    const seen = (m: unknown) => {
      const child = (m as { process: ChildProcess }).process;
      // Announced before it is spawned: its arguments are known a moment later.
      setImmediate(() => child.spawnargs?.some((a) => a.endsWith('host.mjs')) && hosts.push(child));
    };
    subscribe('child_process', seen);
    await expect(TwinHost.start([{ tool: 'x', code: 'export default { name: "x" }' }])).rejects.toThrow(
      /must export default/,
    );
    unsubscribe('child_process', seen);
    expect(hosts).toHaveLength(1);
    await expect.poll(() => hosts[0]?.signalCode ?? hosts[0]?.exitCode, { timeout: 4000 }).not.toBeNull();
  });

  it('a twin cannot bundle a file from outside its project; its own files are fine', async () => {
    const secret = join(dir(), 'secret.json');
    writeFileSync(secret, '{"key":"s3cret"}');
    const code = (from: string) =>
      `import d from ${JSON.stringify(from)}; export default { name: 'x', seed: () => d, call: (a, s) => ({ result: s, state: s }) };`;
    await expect(TwinHost.start([{ tool: 'x', code: code(secret) }])).rejects.toThrow(/outside the project/);

    const project = dir();
    mkdirSync(join(project, '.verctrl', 'twins'), { recursive: true });
    writeFileSync(join(project, 'data.json'), '{"n":1}');
    const file = join(project, '.verctrl', 'twins', 'x.js');
    writeFileSync(file, code(secret));
    await expect(TwinHost.start([{ tool: 'x', file }])).rejects.toThrow(/outside the project/);
    writeFileSync(file, code('../../data.json'));
    const host = await TwinHost.start([{ tool: 'x', file }]);
    expect(await host.seed('x', {})).toEqual({ n: 1 });
    // The hash follows what the twin imports, so cached episodes do too.
    writeFileSync(join(project, 'data.json'), '{"n":2}');
    const next = await TwinHost.start([{ tool: 'x', file }]);
    expect(next.hash).not.toBe(host.hash);
    await Promise.all([host.stop(), next.stop()]);
  });
});

describe('counterparty', () => {
  it('uses the recorded next message while the agent stays equivalent, then simulates', async () => {
    registerScriptedModel('cp-sim', (req) => {
      const sys = req.system ?? '';
      const text = sys.includes('equivalent in intent')
        ? '{"equivalent": false}'
        : '{"message": "But I really need the refund!", "status": "continue"}';
      return {
        text,
        tool_calls: [],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'cp-sim',
      };
    });
    const s = buildScenario(trace)!;
    const cp = new Counterparty(s, new LlmClient(), { provider: 'fixture', model: 'cp-sim' }, 'C1');
    expect(cp.first()).toMatchObject({ message: s.first_message, provenance: 'recorded' });
    const same = await cp.next(
      0,
      'Returns are accepted within 14 days, so this order is outside the window.',
      [],
    );
    expect(same).toMatchObject({ message: 'OK, thanks anyway.', provenance: 'recorded' });
    const cp2 = new Counterparty(s, new LlmClient(), { provider: 'fixture', model: 'cp-sim' }, 'C1');
    const diverged = await cp2.next(0, 'Of course! Send them back any time for a full refund.', []);
    expect(diverged).toMatchObject({ provenance: 'simulated', status: 'continue' });
  });
});

describe('network policy', () => {
  it('denies everything except allowed hosts', async () => {
    const restore = installNetworkPolicy({ hosts: ['api.anthropic.com'] });
    try {
      await expect(fetch('https://example.com/x')).rejects.toBeInstanceOf(NetworkDeniedError);
    } finally {
      restore();
    }
  });

  it('holds for one piece of work: runs side by side keep their own, and nothing is left behind', async () => {
    const seen: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (u: string) => void seen.push(u)) as unknown as typeof fetch;
    try {
      const go = (host: string, other: string) =>
        withNetworkPolicy({ hosts: [host] }, async () => {
          await fetch(`https://${host}/`);
          await expect(fetch(`https://${other}/`)).rejects.toBeInstanceOf(NetworkDeniedError);
        });
      await Promise.all([
        go('a.example', 'b.example'),
        go('b.example', 'a.example'),
        fetch('https://c.example/'),
      ]);
      await fetch('https://a.example/after');
      expect(seen.sort()).toEqual([
        'https://a.example/',
        'https://a.example/after',
        'https://b.example/',
        'https://c.example/',
      ]);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('language detection on mixed-script replies', () => {
  it('keeps Arabic replies that contain English product names as Arabic', () => {
    expect(detectLanguage('Fjord trail runner متوفر بالمقاسات 38, 39, 40، بسعر 129 درهم.')).toBe('ar');
    expect(detectLanguage('The Fjord trail runner costs 129 AED.')).toBe('en');
  });
});
