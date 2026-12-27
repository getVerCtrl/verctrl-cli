import { describe, expect, it } from 'vitest';
import { detectFormat, importTraces } from '../src/index.js';

// Chats saved the way the model APIs take them: the most common log a developer has, with no id anywhere.
const openai = {
  messages: [
    { role: 'system', content: 'You are a shop assistant.' },
    { role: 'user', content: 'Refund order 7' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_order', arguments: '{"id":"7"}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: '{"status":"delivered"}' },
    { role: 'assistant', content: 'Done.' },
  ],
};
const anthropic = {
  messages: [
    { role: 'user', content: 'Refund order 8' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking.' },
        { type: 'tool_use', id: 't1', name: 'get_order', input: { id: '8' } },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '{"status":"new"}' }] },
    { role: 'assistant', content: 'It has not shipped.' },
  ],
};
const read = (name: string, text: string) => {
  expect(detectFormat(name, text)).toBe('chat');
  return importTraces(text, 'chat', name);
};
const roles = (t: { turns: { role: string }[] }) => t.turns.map((x) => x.role).filter((r) => r !== 'system');

describe('chats in the shape of the model APIs', () => {
  it('one file per conversation, with its tool calls', () => {
    const { traces, warnings } = read('chat-1.json', JSON.stringify(openai));
    expect(warnings).toEqual([]);
    expect(traces).toHaveLength(1);
    expect(roles(traces[0]!)).toEqual(['user', 'tool_call', 'tool_result', 'assistant']);
    expect(traces[0]!.turns.find((t) => t.role === 'tool_result')?.tool).toMatchObject({
      name: 'get_order',
      result: { status: 'delivered' },
    });
    // The same chat again is the same chat.
    expect(read('other.json', JSON.stringify(openai)).traces[0]!.id).toBe(traces[0]!.id);
  });

  it('JSON Lines, a bare list of messages, and blocks', () => {
    const { traces } = read('train.jsonl', `${JSON.stringify(openai)}\n${JSON.stringify(anthropic)}\n`);
    expect(traces.map(roles)).toEqual([
      ['user', 'tool_call', 'tool_result', 'assistant'],
      ['user', 'assistant', 'tool_call', 'tool_result', 'assistant'],
    ]);
    expect(read('one.json', JSON.stringify(openai.messages)).traces).toHaveLength(1);
    expect(read('many.json', JSON.stringify([openai.messages, anthropic.messages])).traces).toHaveLength(2);
    const plain = [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
    ];
    expect(read('plain.json', JSON.stringify({ messages: plain })).traces).toHaveLength(1);
  });

  it('keeps the tool calls of conversations that have an id', () => {
    const { traces } = read('c.json', JSON.stringify({ conversations: [{ id: 'a', ...openai }] }));
    expect(traces[0]!.id).toBe('chat:a');
    expect(roles(traces[0]!)).toContain('tool_call');
  });
});
