import { describe, expect, it } from 'vitest';
import { importTraces, parseOtel } from '../src/index.js';

type V = string | number | boolean;
const val = (v: V) =>
  typeof v === 'string'
    ? { stringValue: v }
    : typeof v === 'boolean'
      ? { boolValue: v }
      : Number.isInteger(v)
        ? { intValue: String(v) }
        : { doubleValue: v };
const attrs = (o: Record<string, V>) => Object.entries(o).map(([key, v]) => ({ key, value: val(v) }));
const ns = (sec: number) => `${BigInt(1_767_000_000_000 + Math.round(sec * 1000)) * 1_000_000n}`;

const span = (
  id: string,
  start: number,
  end: number,
  a: Record<string, V>,
  extra: Record<string, unknown> = {},
  traceId = 'abc123',
) => ({
  traceId,
  spanId: id,
  name: id,
  startTimeUnixNano: ns(start),
  endTimeUnixNano: ns(end),
  attributes: attrs(a),
  ...extra,
});

const otlp = (spans: unknown[], resource: Record<string, V> = { 'service.name': 'support-bot' }) => ({
  resourceSpans: [
    { resource: { attributes: attrs(resource) }, scopeSpans: [{ scope: { name: 'x' }, spans }] },
  ],
});

describe('parseOtel: newer gen_ai.input.messages attributes', () => {
  const sys = { role: 'system', parts: [{ type: 'text', content: 'You are a refund agent.' }] };
  const u1 = { role: 'user', parts: [{ type: 'text', content: 'Refund order 42 please' }] };
  const a1 = {
    role: 'assistant',
    parts: [{ type: 'tool_call', id: 'call_1', name: 'lookup_order', arguments: { order_id: 42 } }],
  };
  const t1 = {
    role: 'tool',
    parts: [{ type: 'tool_call_response', id: 'call_1', response: { status: 'delivered' } }],
  };
  const a2 = { role: 'assistant', parts: [{ type: 'text', content: 'Refund issued for order 42.' }] };

  const doc = otlp([
    // Out of order on purpose: spans must be sorted by start time.
    span('llm2', 3, 4, {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
      'gen_ai.request.model': 'gpt-x',
      'gen_ai.input.messages': JSON.stringify([sys, u1, a1, t1]),
      'gen_ai.output.messages': JSON.stringify([a2]),
    }),
    span('llm1', 0, 1, {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
      'gen_ai.request.model': 'gpt-x',
      'gen_ai.response.model': 'gpt-x-2026',
      'gen_ai.input.messages': JSON.stringify([sys, u1]),
      'gen_ai.output.messages': JSON.stringify([a1]),
    }),
    span('tool', 2, 2.5, {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'lookup_order',
      'gen_ai.tool.call.id': 'call_1',
      'gen_ai.tool.call.arguments': '{"order_id":42}',
      'gen_ai.tool.call.result': '{"status":"delivered"}',
      'verctrl.outcome.refunded': true,
    }),
  ]);

  it('de-duplicates history across LLM spans and keeps one ordered turn list', () => {
    const { traces, warnings } = parseOtel(doc);
    expect(warnings).toEqual([]);
    expect(traces).toHaveLength(1);
    const t = traces[0]!;
    expect(t.id).toBe('otel:abc123');
    expect(t.source).toBe('otel');
    expect(t.turns.map((x) => x.role)).toEqual(['system', 'user', 'tool_call', 'tool_result', 'assistant']);
    expect(t.turns[2]!.tool).toEqual({ name: 'lookup_order', call_id: 'call_1', args: { order_id: 42 } });
    expect(t.turns[3]!.tool).toEqual({
      name: 'lookup_order',
      call_id: 'call_1',
      result: { status: 'delivered' },
    });
    expect(t.turns[4]!.content).toBe('Refund issued for order 42.');
    expect(t.turns.every((x) => typeof x.timestamp === 'string')).toBe(true);
    expect(t.model).toEqual({ provider: 'openai', name: 'gpt-x-2026' });
    expect(t.outcome).toEqual({ refunded: true });
    expect(t.metadata?.service_name).toBe('support-bot');
    expect(t.started_at).toBe(new Date(1_767_000_000 * 1000).toISOString());
  });
});

describe('parseOtel: span events', () => {
  const ev = (name: string, a: Record<string, V>, t: number) => ({
    name,
    timeUnixNano: ns(t),
    attributes: attrs(a),
  });
  const toolCalls = JSON.stringify([
    { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Dubai"}' } },
  ]);
  const doc = otlp(
    [
      span(
        'llm1',
        0,
        1,
        { 'gen_ai.system': 'anthropic', 'gen_ai.request.model': 'claude-x' },
        {
          events: [
            ev('gen_ai.system.message', { content: 'Be brief.' }, 0),
            ev('gen_ai.user.message', { content: 'ما هو الطقس في دبي؟' }, 0),
            ev('gen_ai.choice', { index: 0, finish_reason: 'tool_calls', tool_calls: toolCalls }, 1),
          ],
        },
      ),
      span(
        'llm2',
        2,
        3,
        { 'gen_ai.system': 'anthropic', 'gen_ai.request.model': 'claude-x', 'app.outcome.csat': 5 },
        {
          events: [
            ev('gen_ai.system.message', { content: 'Be brief.' }, 2),
            ev('gen_ai.user.message', { content: 'ما هو الطقس في دبي؟' }, 2),
            ev('gen_ai.assistant.message', { tool_calls: toolCalls }, 2),
            ev('gen_ai.tool.message', { content: '{"temp_c":31}', id: 'c1' }, 2),
            ev('gen_ai.choice', { content: 'الجو مشمس و ٣١ درجة.' }, 3),
          ],
        },
      ),
    ],
    { 'service.name': 'weather', 'verctrl.outcome.resolved': true },
  );

  it('reads event messages, preserves Arabic exactly and de-duplicates history', () => {
    const { traces, warnings } = parseOtel(doc);
    expect(warnings).toEqual([]);
    const t = traces[0]!;
    expect(t.turns.map((x) => x.role)).toEqual(['system', 'user', 'tool_call', 'tool_result', 'assistant']);
    expect(t.turns[1]!.content).toBe('ما هو الطقس في دبي؟');
    expect(t.turns[2]!.tool).toEqual({ name: 'get_weather', call_id: 'c1', args: { city: 'Dubai' } });
    expect(t.turns[3]!.tool).toEqual({ name: 'get_weather', call_id: 'c1', result: { temp_c: 31 } });
    expect(t.turns[4]!.content).toBe('الجو مشمس و ٣١ درجة.');
    expect(t.model).toEqual({ provider: 'anthropic', name: 'claude-x' });
    expect(t.outcome).toEqual({ resolved: true, csat: 5 });
  });

  it('keeps a repeated identical user message when it really was sent twice', () => {
    const u = (c: string) => ({ role: 'user', parts: [{ type: 'text', content: c }] });
    const a = (c: string) => ({ role: 'assistant', parts: [{ type: 'text', content: c }] });
    const d = otlp([
      span('l1', 0, 1, {
        'gen_ai.input.messages': JSON.stringify([u('yes')]),
        'gen_ai.output.messages': JSON.stringify([a('Confirm?')]),
      }),
      span('l2', 2, 3, {
        'gen_ai.input.messages': JSON.stringify([u('yes'), a('Confirm?'), u('yes')]),
        'gen_ai.output.messages': JSON.stringify([a('Done.')]),
      }),
    ]);
    const t = parseOtel(d).traces[0]!;
    expect(t.turns.map((x) => `${x.role}:${x.content}`)).toEqual([
      'user:yes',
      'assistant:Confirm?',
      'user:yes',
      'assistant:Done.',
    ]);
  });
});

describe('parseOtel: grouping and malformed input', () => {
  it('groups spans by traceId and skips traces without conversation turns', () => {
    const msg = (c: string) => JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: c }] }]);
    const doc = otlp([
      span('a', 0, 1, { 'gen_ai.input.messages': msg('one') }, {}, 't1'),
      span('b', 0, 1, { 'gen_ai.input.messages': msg('two') }, {}, 't2'),
      span('c', 0, 1, { 'http.method': 'GET' }, {}, 't3'),
    ]);
    const { traces, warnings } = parseOtel(doc);
    expect(traces.map((t) => t.id)).toEqual(['otel:t1', 'otel:t2']);
    expect(warnings).toEqual(['otel:t3: no user or assistant turns, skipped']);
  });

  it('warns rather than crashes on malformed spans and attributes', () => {
    const doc = {
      resourceSpans: [
        'nope',
        {
          scopeSpans: [
            {
              spans: [
                42,
                { spanId: 'no-trace' },
                span('ok', 0, 1, {
                  'gen_ai.input.messages': '[{"role":"user","parts":[{"type":"text","content":"hi"}]}',
                }),
                span('ok2', 1, 2, {
                  'gen_ai.input.messages': '[{"role":"user","parts":[{"type":"text","content":"hello"}]}]',
                }),
                { traceId: 'abc123', spanId: 'weird', attributes: [{ key: 'x' }, null, { value: {} }] },
              ],
            },
          ],
        },
      ],
    };
    const { traces, warnings } = parseOtel(doc);
    expect(traces).toHaveLength(1);
    expect(traces[0]!.turns.map((t) => t.content)).toEqual(['hello']);
    expect(warnings.length).toBeGreaterThanOrEqual(3);
    expect(parseOtel(null).warnings).toEqual(['otel: no resourceSpans found']);
  });

  it('imports OTLP JSON Lines through importTraces', () => {
    const one = otlp([
      span('x', 0, 1, {
        'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: 'q' }] }]),
      }),
    ]);
    const text = `${JSON.stringify(one)}\n${JSON.stringify(one).replace('abc123', 'def456')}\n`;
    const { traces } = importTraces(text, 'otel', 'spans.jsonl');
    expect(traces.map((t) => t.id)).toEqual(['otel:abc123', 'otel:def456']);
  });
});
