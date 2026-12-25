import { describe, expect, it } from 'vitest';
import { LlmClient, registerScriptedModel, trackUsage } from '../src/index.js';

describe('trackUsage', () => {
  it('counts only its own calls when chats run side by side on one client', async () => {
    registerScriptedModel('usage-sim', async () => {
      await new Promise((r) => setTimeout(r, 5));
      return {
        text: 'ok',
        tool_calls: [],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'usage-sim',
      };
    });
    const llm = new LlmClient();
    const chat = (n: number) =>
      trackUsage(async () => {
        for (let i = 0; i < n; i++)
          await llm.complete({
            provider: 'fixture',
            model: 'usage-sim',
            sample: `${n}:${i}`,
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          });
      });
    const out = await Promise.all([1, 2, 3].map(chat));
    expect(out.map((x) => x.usage.calls)).toEqual([1, 2, 3]);
    expect(llm.stats.calls).toBe(6);
  });
});
