import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { importTraces, parseChatCsv, parseChatJson } from '../src/index.js';

const csv = readFileSync(new URL('./fixtures/chat.csv', import.meta.url), 'utf8');

describe('parseChatCsv', () => {
  it('reads a BOM-prefixed CSV with quoted commas and newlines', () => {
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const { traces, warnings } = parseChatCsv(csv);
    expect(traces.map((t) => t.id)).toEqual(['chat:c1', 'chat:c2']);
    const c1 = traces[0]!;
    expect(c1.source).toBe('chat');
    expect(c1.turns.map((t) => t.role)).toEqual([
      'user',
      'assistant',
      'tool_call',
      'tool_result',
      'user',
      'assistant',
    ]);
    expect(c1.turns[0]!.content).toBe('Hi, I need a refund for order 42, please');
    expect(c1.turns[1]!.content).toBe('Let me check that.\nOne moment.');
    expect(c1.turns[2]!.tool).toEqual({ name: 'lookup_order', call_id: 'c1:1', args: { order_id: 42 } });
    expect(c1.turns[3]!.tool).toEqual({
      name: 'lookup_order',
      call_id: 'c1:1',
      result: { status: 'delivered', total: 19.5 },
    });
    // Sorted by timestamp: "thanks!" (08:00:07) lands before the final reply (08:00:10).
    expect(c1.turns[4]!.content).toBe('thanks!');
    expect(c1.outcome).toEqual({ resolved: true, csat: 5 });
    expect(c1.started_at).toBe('2026-11-03T08:00:00.000Z');
    expect(c1.turns[0]!.timestamp).toBe('2026-11-03T08:00:00.000Z');

    const c2 = traces[1]!;
    expect(c2.turns.map((t) => t.content)).toEqual([
      'مرحبا، أريد إلغاء اشتراكي',
      'تم إلغاء اشتراكك، شكراً لك.',
    ]);
    expect(c2.outcome).toEqual({ value: 'resolved' });

    expect(warnings).toEqual([
      'chat row 8: unknown role "narrator", skipped',
      'chat row 9: missing conversation_id, skipped',
      'chat:c3: no user or assistant turns, skipped',
    ]);
  });

  it('keeps file order when any timestamp is missing, and the last outcome wins', () => {
    const text = [
      'conversation_id,role,content,timestamp,outcome',
      'x,user,first,2026-01-01T00:00:10Z,{"resolved": false}',
      'x,assistant,second,,',
      'x,user,third,2026-01-01T00:00:01Z,"{""resolved"": true}"',
    ].join('\n');
    const t = parseChatCsv(text).traces[0]!;
    expect(t.turns.map((x) => x.content)).toEqual(['first', 'second', 'third']);
    expect(t.outcome).toEqual({ resolved: true });
  });

  it('survives malformed CSV without throwing', () => {
    const text = 'conversation_id,role,content\nx,user,"unterminated\ny,user,ok\n';
    const res = parseChatCsv(text);
    expect(Array.isArray(res.traces)).toBe(true);
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(parseChatCsv('').traces).toEqual([]);
    expect(parseChatCsv('a,b\n1,2\n').warnings).toContain('chat csv: missing column conversation_id');
  });
});

describe('parseChatJson', () => {
  it('reads the nested conversations form with tool rows and Arabic text', () => {
    const { traces, warnings } = parseChatJson({
      conversations: [
        {
          id: 'conv-1',
          outcome: { resolved: true, refunded: 25 },
          messages: [
            { role: 'Customer', content: 'أين طردي؟', timestamp: '2026-11-04T12:00:00Z' },
            {
              role: 'assistant',
              content: '',
              timestamp: '2026-11-04T12:00:02Z',
              tool_name: 'track_parcel',
              tool_input: { parcel: 'P-9' },
              tool_output: '{"eta":"tomorrow"}',
            },
            { role: 'ai', content: 'سيصل غداً.', timestamp: '2026-11-04T12:00:04Z' },
            'garbage',
          ],
        },
        { id: 'conv-2', messages: [{ role: 'system', content: 'only system' }] },
        { messages: [] },
      ],
    });
    expect(traces).toHaveLength(1);
    const t = traces[0]!;
    expect(t.id).toBe('chat:conv-1');
    expect(t.turns.map((x) => x.role)).toEqual(['user', 'tool_call', 'tool_result', 'assistant']);
    expect(t.turns[0]!.content).toBe('أين طردي؟');
    expect(t.turns[1]!.tool?.args).toEqual({ parcel: 'P-9' });
    expect(t.turns[2]!.tool?.result).toEqual({ eta: 'tomorrow' });
    expect(t.turns[3]!.content).toBe('سيصل غداً.');
    expect(t.outcome).toEqual({ resolved: true, refunded: 25 });
    expect(warnings).toEqual([
      'chat json: conversation conv-1 message 3 is not an object, skipped',
      'chat:conv-2: no user or assistant turns, skipped',
      'chat:4f53cda18c2b: no user or assistant turns, skipped',
    ]);
  });

  it('reads an array of rows, including a separate tool-role result row', () => {
    const { traces } = parseChatJson([
      { conversation_id: 7, role: 'user', content: 'balance?' },
      { conversation_id: 7, role: 'assistant', content: '', tool_name: 'get_balance', tool_input: 'acct-1' },
      { conversation_id: 7, role: 'tool', tool_name: 'get_balance', content: '120.00' },
      { conversation_id: 7, role: 'assistant', content: 'You have 120.00.', outcome: 'resolved' },
    ]);
    const t = traces[0]!;
    expect(t.id).toBe('chat:7');
    expect(t.turns.map((x) => x.role)).toEqual(['user', 'tool_call', 'tool_result', 'assistant']);
    expect(t.turns[1]!.tool).toEqual({ name: 'get_balance', call_id: '7:1', args: 'acct-1' });
    expect(t.turns[2]!.tool).toEqual({ name: 'get_balance', call_id: '7:1', result: '120.00' });
    expect(t.outcome).toEqual({ value: 'resolved' });
  });

  it('rejects non-array input with a warning', () => {
    expect(parseChatJson({ foo: 1 }).warnings).toEqual([
      'chat json: expected an array of rows or { conversations: [...] }',
    ]);
  });
});

describe('importTraces chat', () => {
  it('chooses CSV or JSON by extension or content', () => {
    expect(importTraces(csv, 'chat', 'log.csv').traces).toHaveLength(2);
    expect(importTraces(csv, 'chat').traces).toHaveLength(2);
    const json = JSON.stringify([
      { conversation_id: 'a', role: 'user', content: 'hi' },
      { conversation_id: 'a', role: 'assistant', content: 'hello' },
    ]);
    expect(importTraces(json, 'chat', 'log.json').traces[0]!.turns).toHaveLength(2);
    expect(importTraces(json, 'chat').traces[0]!.turns).toHaveLength(2);
  });
});
