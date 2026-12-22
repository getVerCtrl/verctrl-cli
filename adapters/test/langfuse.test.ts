import { describe, expect, it } from 'vitest';
import { importTraces, parseLangfuse } from '../src/index.js';

const sys = { role: 'system', content: 'You are a billing agent.' };
const u1 = { role: 'user', content: 'Why was I charged twice?' };
const a1 = {
  role: 'assistant',
  content: null,
  tool_calls: [
    { id: 'call_9', type: 'function', function: { name: 'list_charges', arguments: '{"customer":"c_1"}' } },
  ],
};
const tool1 = { role: 'tool', tool_call_id: 'call_9', content: '[{"amount":10},{"amount":10}]' };

const trace = {
  id: 'tr-1',
  timestamp: '2026-11-01T10:00:00.000Z',
  name: 'support-chat',
  sessionId: 's-1',
  userId: 'u-1',
  input: 'Why was I charged twice?',
  output: 'You were charged twice by mistake; a refund is on its way.',
  metadata: { channel: 'web' },
  scores: [
    { name: 'resolved', value: 1 },
    { name: 'csat', value: 4 },
    { name: 'sentiment', value: null, stringValue: 'positive' },
  ],
  observations: [
    {
      id: 'o3',
      type: 'GENERATION',
      name: 'chat',
      parentObservationId: 'root',
      startTime: '2026-11-01T10:00:03.000Z',
      endTime: '2026-11-01T10:00:04.000Z',
      model: 'gpt-x',
      input: [sys, u1, a1, tool1],
      output: { role: 'assistant', content: 'You were charged twice by mistake; a refund is on its way.' },
    },
    {
      id: 'root',
      type: 'SPAN',
      name: 'agent-run',
      startTime: '2026-11-01T10:00:00.000Z',
      endTime: '2026-11-01T10:00:05.000Z',
      input: { question: 'Why was I charged twice?' },
      output: 'done',
    },
    {
      id: 'o1',
      type: 'GENERATION',
      name: 'chat',
      parentObservationId: 'root',
      startTime: '2026-11-01T10:00:00.500Z',
      endTime: '2026-11-01T10:00:01.000Z',
      model: 'gpt-x',
      input: [sys, u1],
      output: a1,
    },
    {
      id: 'o2',
      type: 'TOOL',
      name: 'list_charges',
      parentObservationId: 'root',
      startTime: '2026-11-01T10:00:02.000Z',
      endTime: '2026-11-01T10:00:02.500Z',
      input: { customer: 'c_1' },
      output: [{ amount: 10 }, { amount: 10 }],
    },
    { id: 'e1', type: 'EVENT', name: 'log', startTime: '2026-11-01T10:00:02.600Z' },
  ],
};

describe('parseLangfuse', () => {
  it('builds ordered turns from generations and tool spans, de-duplicating history', () => {
    const { traces, warnings } = parseLangfuse({ data: [trace] });
    expect(warnings).toEqual([]);
    expect(traces).toHaveLength(1);
    const t = traces[0]!;
    expect(t.id).toBe('langfuse:tr-1');
    expect(t.source).toBe('langfuse');
    expect(t.turns.map((x) => x.role)).toEqual(['system', 'user', 'tool_call', 'tool_result', 'assistant']);
    expect(t.turns[2]!.tool).toEqual({ name: 'list_charges', call_id: 'call_9', args: { customer: 'c_1' } });
    expect(t.turns[3]!.tool).toEqual({
      name: 'list_charges',
      call_id: 'call_9',
      result: [{ amount: 10 }, { amount: 10 }],
    });
    expect(t.turns[2]!.timestamp).toBe('2026-11-01T10:00:01.000Z');
    expect(t.turns[4]!.content).toContain('refund is on its way');
    expect(t.model).toEqual({ name: 'gpt-x' });
    expect(t.outcome).toEqual({ resolved: 1, csat: 4, sentiment: 'positive' });
    expect(t.started_at).toBe('2026-11-01T10:00:00.000Z');
    expect(t.metadata).toMatchObject({ name: 'support-chat', session_id: 's-1', user_id: 'u-1' });
  });

  it('accepts a bare array, Anthropic content blocks and Arabic text', () => {
    const { traces } = parseLangfuse([
      {
        id: 'tr-2',
        observations: [
          {
            type: 'GENERATION',
            startTime: '2026-11-01T10:00:00Z',
            input: [{ role: 'user', content: [{ type: 'text', text: 'أريد استرداد المبلغ' }] }],
            output: {
              role: 'assistant',
              content: [
                { type: 'text', text: 'سأتحقق من طلبك.' },
                { type: 'tool_use', id: 'tu_1', name: 'get_order', input: { id: 7 } },
              ],
            },
          },
          {
            type: 'GENERATION',
            startTime: '2026-11-01T10:00:02Z',
            input: [
              { role: 'user', content: [{ type: 'text', text: 'أريد استرداد المبلغ' }] },
              {
                role: 'assistant',
                content: [
                  { type: 'text', text: 'سأتحقق من طلبك.' },
                  { type: 'tool_use', id: 'tu_1', name: 'get_order', input: { id: 7 } },
                ],
              },
              {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"paid":true}' }],
              },
            ],
            output: 'تم.',
          },
        ],
      },
    ]);
    const t = traces[0]!;
    expect(t.turns.map((x) => x.role)).toEqual([
      'user',
      'assistant',
      'tool_call',
      'tool_result',
      'assistant',
    ]);
    expect(t.turns[0]!.content).toBe('أريد استرداد المبلغ');
    expect(t.turns[3]!.tool).toEqual({ name: 'get_order', call_id: 'tu_1', result: { paid: true } });
    expect(t.turns[4]!.content).toBe('تم.');
  });

  it('falls back to trace input/output when there are no generations', () => {
    const { traces } = parseLangfuse([
      { id: 'tr-3', input: 'hello', output: { role: 'assistant', content: 'hi' } },
    ]);
    expect(traces[0]!.turns.map((x) => `${x.role}:${x.content}`)).toEqual(['user:hello', 'assistant:hi']);
  });

  it('skips malformed records with warnings', () => {
    const { traces, warnings } = parseLangfuse([42, { id: 'empty', observations: ['bad'] }, null]);
    expect(traces).toEqual([]);
    expect(warnings).toContain('langfuse: record 0 is not an object, skipped');
    expect(warnings).toContain('langfuse:empty: observation 0 is not an object, skipped');
    expect(warnings).toContain('langfuse:empty: no user or assistant turns, skipped');
    expect(parseLangfuse('nope').warnings[0]).toMatch(/expected an array/);
  });

  it('imports text via importTraces and reports invalid JSON', () => {
    expect(importTraces(JSON.stringify([trace]), 'langfuse').traces).toHaveLength(1);
    const bad = importTraces('{"data": [', 'langfuse');
    expect(bad.traces).toEqual([]);
    expect(bad.warnings[0]).toBe('input is not valid JSON or JSON Lines');
  });
});
