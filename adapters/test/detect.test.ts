import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { detectFormat, importTraces, MAX_CONTENT_CHARS, parseChatJson, parseOtel } from '../src/index.js';

const otel = JSON.stringify({ resourceSpans: [{ resource: {}, scopeSpans: [{ spans: [] }] }] });
const langfuseArray = JSON.stringify([{ id: 't', timestamp: '2026-01-01T00:00:00Z', observations: [] }]);
const langfuseData = JSON.stringify({ data: [{ id: 't', observations: [], scores: [] }] });
const langsmith = `${JSON.stringify({ id: 'r', trace_id: 't', run_type: 'llm', inputs: {} })}\n${JSON.stringify({ id: 'r2', run_type: 'tool' })}`;
const chatJsonRows = JSON.stringify([{ conversation_id: 'a', role: 'user', content: 'hi' }]);
const chatJsonNested = JSON.stringify({ conversations: [{ id: 'a', messages: [] }] });
const chatCsv = readFileSync(new URL('./fixtures/chat.csv', import.meta.url), 'utf8');

describe('detectFormat', () => {
  it('recognises each format from content', () => {
    expect(detectFormat('export.json', otel)).toBe('otel');
    expect(detectFormat('spans.jsonl', `${otel}\n${otel}`)).toBe('otel');
    expect(detectFormat('export.json', langfuseArray)).toBe('langfuse');
    expect(detectFormat('export.json', langfuseData)).toBe('langfuse');
    expect(detectFormat('runs.jsonl', langsmith)).toBe('langsmith');
    expect(detectFormat('chat.json', chatJsonRows)).toBe('chat');
    expect(detectFormat('chat.json', chatJsonNested)).toBe('chat');
    expect(detectFormat('chat.csv', chatCsv)).toBe('chat');
    expect(detectFormat('data.txt', chatCsv)).toBe('chat');
  });

  it('uses the file name only as a tie-breaker and returns null when unknown', () => {
    expect(detectFormat('my-langsmith-export.json', '[]')).toBe('langsmith');
    expect(detectFormat('random.json', '{"hello": 1}')).toBeNull();
    expect(detectFormat('notes.txt', 'just some text')).toBeNull();
    expect(detectFormat('empty.json', '')).toBeNull();
  });
});

describe('untrusted input', () => {
  it('never lets keys like __proto__ reach object prototypes', () => {
    const res = parseChatJson(
      JSON.parse(
        '[{"conversation_id":"p","role":"user","content":"x","outcome":"{\\"__proto__\\":{\\"polluted\\":1}}"},' +
          '{"conversation_id":"p","role":"assistant","content":"y","tool_name":"t","tool_input":"{\\"__proto__\\":{\\"polluted\\":1}}"}]',
      ),
    );
    expect(res.traces).toHaveLength(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(res.traces[0]!.outcome).toBeUndefined();
    const args = res.traces[0]!.turns.find((t) => t.role === 'tool_call')!.tool!.args as object;
    expect(Object.getPrototypeOf(args)).toBe(Object.prototype);
    expect(Object.keys(args)).toEqual([]);
  });

  it('truncates oversized content with a warning', () => {
    const big = 'a'.repeat(MAX_CONTENT_CHARS * 2);
    const { traces, warnings } = parseChatJson([
      { conversation_id: 'b', role: 'user', content: big },
      { conversation_id: 'b', role: 'assistant', content: 'ok' },
    ]);
    expect(traces[0]!.turns[0]!.content!.length).toBeLessThan(MAX_CONTENT_CHARS + 20);
    expect(warnings).toEqual([`chat:b: 1 turns truncated to ${MAX_CONTENT_CHARS} characters`]);
  });

  it('treats content as data: nothing in it is evaluated', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal placeholder is the point of the test
    const payload = '${process.exit(1)} <script>alert(1)</script> {{constructor.constructor("x")()}}';
    const { traces } = parseChatJson([
      { conversation_id: 'e', role: 'user', content: payload },
      { conversation_id: 'e', role: 'assistant', content: 'ok' },
    ]);
    expect(traces[0]!.turns[0]!.content).toBe(payload);
  });

  it('does not crash on arbitrary garbage for any format', () => {
    const inputs = ['', 'null', '42', '"x"', '[1,2,3]', '{"resourceSpans": "no"}', '{{{{', '﻿', 'a,b,c\n"'];
    for (const text of inputs) {
      for (const format of ['otel', 'langfuse', 'langsmith', 'chat'] as const) {
        const res = importTraces(text, format);
        expect(res.traces).toEqual([]);
        expect(Array.isArray(res.warnings)).toBe(true);
      }
    }
    expect(
      parseOtel({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: 'x', events: [null, 1] }] }] }] })
        .traces,
    ).toEqual([]);
  });
});
