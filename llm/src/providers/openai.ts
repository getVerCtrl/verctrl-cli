import OpenAI from 'openai';
import type { LlmRequest, LlmResponse, ProviderClient } from '../types.js';

/** OpenAI Chat Completions, also used for any OpenAI-compatible endpoint via base_url. */
export function openaiProvider(opts: { apiKey?: string; baseURL?: string } = {}): ProviderClient {
  const clients = new Map<string, OpenAI>();
  const get = (baseURL?: string) => {
    const key = baseURL ?? opts.baseURL ?? '';
    let c = clients.get(key);
    if (!c) {
      c = new OpenAI({
        maxRetries: 4,
        apiKey: opts.apiKey || process.env.OPENAI_API_KEY || 'unset',
        ...(baseURL || opts.baseURL ? { baseURL: baseURL ?? opts.baseURL } : {}),
      });
      clients.set(key, c);
    }
    return c;
  };
  return {
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
      if (req.system) messages.push({ role: 'system', content: req.system });
      for (const m of req.messages) {
        if (m.role === 'assistant') {
          const text = m.content
            .filter((b) => b.type === 'text')
            .map((b) => (b.type === 'text' ? b.text : ''));
          const calls = m.content.flatMap((b) =>
            b.type === 'tool_call'
              ? [
                  {
                    id: b.id,
                    type: 'function' as const,
                    function: { name: b.name, arguments: JSON.stringify(b.args ?? {}) },
                  },
                ]
              : [],
          );
          messages.push({
            role: 'assistant',
            content: text.join('') || null,
            ...(calls.length ? { tool_calls: calls } : {}),
          });
        } else {
          for (const b of m.content) {
            if (b.type === 'tool_result') {
              messages.push({
                role: 'tool',
                tool_call_id: b.id,
                content: typeof b.result === 'string' ? b.result : JSON.stringify(b.result),
              });
            } else if (b.type === 'text') {
              messages.push({ role: 'user', content: b.text });
            }
          }
        }
      }
      const params = req.params ?? {};
      const res = await get(req.base_url).chat.completions.create({
        model: req.model,
        messages,
        ...(typeof params.temperature === 'number' ? { temperature: params.temperature } : {}),
        ...(req.max_tokens ? { max_completion_tokens: req.max_tokens } : {}),
        ...(req.tools?.length
          ? {
              tools: req.tools.map((t) => ({
                type: 'function' as const,
                function: { name: t.name, description: t.description ?? '', parameters: t.input_schema },
              })),
            }
          : {}),
      });
      const choice = res.choices[0];
      const msg = choice?.message;
      const tool_calls = (msg?.tool_calls ?? []).flatMap((c) =>
        c.type === 'function'
          ? [{ id: c.id, name: c.function.name, args: safeJson(c.function.arguments) }]
          : [],
      );
      return {
        text: msg?.content ?? '',
        tool_calls,
        stop_reason:
          choice?.finish_reason === 'tool_calls'
            ? 'tool_use'
            : choice?.finish_reason === 'length'
              ? 'max_tokens'
              : choice?.finish_reason === 'content_filter'
                ? 'refusal'
                : 'end_turn',
        usage: {
          input_tokens: res.usage?.prompt_tokens ?? 0,
          output_tokens: res.usage?.completion_tokens ?? 0,
        },
        model: res.model,
      };
    },
  };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return { _raw: s };
  }
}
