import { describe, expect, it } from 'vitest';
import { importTraces, parseLangsmith } from '../src/index.js';

const human = (content: string) => ({ type: 'human', data: { content } });
const aiTool = {
  type: 'ai',
  data: { content: '', tool_calls: [{ name: 'search_kb', args: { q: 'reset password' }, id: 'tc_1' }] },
};
const toolMsg = {
  type: 'tool',
  data: { content: 'Use the reset link.', tool_call_id: 'tc_1', name: 'search_kb' },
};
const sys = {
  lc: 1,
  type: 'constructor',
  id: ['langchain', 'schema', 'messages', 'SystemMessage'],
  kwargs: { content: 'Help users.' },
};

const runs = [
  {
    id: 'r-root',
    trace_id: 'T1',
    parent_run_id: null,
    run_type: 'chain',
    name: 'Agent',
    start_time: '2026-11-02T09:00:00.000000',
    end_time: '2026-11-02T09:00:09.000000',
    inputs: { messages: [human('How do I reset my password?')] },
    outputs: { output: 'Click "Forgot password".' },
    feedback_stats: { correctness: { n: 1, avg: 1 }, user_score: { n: 2, avg: 0.5 } },
  },
  {
    id: 'r-llm2',
    trace_id: 'T1',
    parent_run_id: 'r-root',
    run_type: 'llm',
    name: 'ChatModel',
    start_time: '2026-11-02T09:00:05.000000',
    end_time: '2026-11-02T09:00:06.000000',
    inputs: { messages: [[sys, human('How do I reset my password?'), aiTool, toolMsg]] },
    outputs: {
      generations: [
        [
          {
            text: 'Click "Forgot password".',
            message: {
              lc: 1,
              type: 'constructor',
              id: ['langchain', 'schema', 'messages', 'AIMessage'],
              kwargs: { content: 'Click "Forgot password".' },
            },
          },
        ],
      ],
    },
    extra: { metadata: { ls_provider: 'openai' }, invocation_params: { model: 'gpt-x' } },
  },
  {
    id: 'r-llm1',
    trace_id: 'T1',
    parent_run_id: 'r-root',
    run_type: 'llm',
    name: 'ChatModel',
    start_time: '2026-11-02T09:00:01.000000',
    end_time: '2026-11-02T09:00:02.000000',
    inputs: { messages: [[sys, human('How do I reset my password?')]] },
    outputs: { generations: [[{ text: '', message: aiTool }]] },
    extra: { metadata: { ls_provider: 'openai' }, invocation_params: { model_name: 'gpt-x' } },
  },
  {
    id: 'r-tool',
    trace_id: 'T1',
    parent_run_id: 'r-root',
    run_type: 'tool',
    name: 'search_kb',
    start_time: '2026-11-02T09:00:03.000000',
    end_time: '2026-11-02T09:00:04.000000',
    inputs: { input: '{"q": "reset password"}' },
    outputs: { output: 'Use the reset link.' },
  },
];

const jsonl = runs.map((r) => JSON.stringify(r)).join('\n');

describe('parseLangsmith', () => {
  it('groups runs by trace and reads LangChain-format messages', () => {
    const { traces, warnings } = parseLangsmith(jsonl);
    expect(warnings).toEqual([]);
    expect(traces).toHaveLength(1);
    const t = traces[0]!;
    expect(t.id).toBe('langsmith:T1');
    expect(t.source).toBe('langsmith');
    expect(t.turns.map((x) => x.role)).toEqual(['system', 'user', 'tool_call', 'tool_result', 'assistant']);
    expect(t.turns[0]!.content).toBe('Help users.');
    expect(t.turns[2]!.tool).toEqual({ name: 'search_kb', call_id: 'tc_1', args: { q: 'reset password' } });
    expect(t.turns[3]!.tool).toEqual({ name: 'search_kb', call_id: 'tc_1', result: 'Use the reset link.' });
    expect(t.turns[4]!.content).toBe('Click "Forgot password".');
    expect(t.model).toEqual({ provider: 'openai', name: 'gpt-x' });
    expect(t.outcome).toEqual({ correctness: 1, user_score: 0.5 });
    expect(t.started_at).toBe('2026-11-02T09:00:00.000Z');
  });

  it('accepts {role, content} messages, falls back to root id and preserves Arabic', () => {
    const text = [
      JSON.stringify({
        id: 'p',
        run_type: 'chain',
        name: 'root',
        start_time: '2026-11-02T10:00:00Z',
        inputs: {},
      }),
      JSON.stringify({
        id: 'c',
        parent_run_id: 'p',
        run_type: 'llm',
        start_time: '2026-11-02T10:00:01Z',
        inputs: { messages: [{ role: 'user', content: 'مرحبا، أين طلبي؟' }] },
        outputs: { output: { role: 'assistant', content: 'طلبك في الطريق.' } },
      }),
    ].join('\n');
    const { traces } = parseLangsmith(text);
    expect(traces[0]!.id).toBe('langsmith:p');
    expect(traces[0]!.turns.map((x) => x.content)).toEqual(['مرحبا، أين طلبي؟', 'طلبك في الطريق.']);
  });

  it('skips malformed lines and runs with warnings', () => {
    const text = `${jsonl}\n{not json\n"a string"\n{"run_type":"llm"}\n`;
    const { traces, warnings } = parseLangsmith(text);
    expect(traces).toHaveLength(1);
    expect(warnings).toEqual([
      'langsmith line 5: not valid JSON, skipped',
      'langsmith: record 5 is not an object, skipped',
      'langsmith: record 6 has no id, skipped',
    ]);
  });

  it('is reachable through importTraces', () => {
    expect(importTraces(jsonl, 'langsmith', 'runs.jsonl').traces).toHaveLength(1);
  });
});
