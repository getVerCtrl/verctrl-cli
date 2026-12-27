import Anthropic from '@anthropic-ai/sdk';
import type { LlmMessage, LlmRequest, LlmResponse, ProviderClient } from '../types.js';
import { outputLimit } from './own-roles.js';

/**
 * Anthropic Messages API. Current Claude models reject sampling params (temperature, top_p, top_k)
 * and forced tool_choice, so neither is sent. Assistant turns are replayed with their raw content
 * so thinking blocks go back unchanged.
 */
export function anthropicProvider(opts: { apiKey?: string; baseURL?: string } = {}): ProviderClient {
  let client: Anthropic | null = null;
  const get = () => {
    client ??= new Anthropic({
      maxRetries: 4,
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
    });
    return client;
  };
  return {
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const res = await get().messages.create({
        model: req.model,
        max_tokens: outputLimit(req) ?? 16000,
        ...(req.system ? { system: req.system } : {}),
        messages: req.messages.map(toAnthropic),
        ...(req.tools?.length
          ? {
              tools: req.tools.map((t) => ({
                name: t.name,
                description: t.description ?? '',
                input_schema: t.input_schema as Anthropic.Tool.InputSchema,
              })),
            }
          : {}),
      });
      const text = res.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('');
      const tool_calls = res.content
        .filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
        .map((b) => ({ id: b.id, name: b.name, args: b.input }));
      return {
        text,
        tool_calls,
        stop_reason:
          res.stop_reason === 'tool_use'
            ? 'tool_use'
            : res.stop_reason === 'end_turn'
              ? 'end_turn'
              : res.stop_reason === 'max_tokens'
                ? 'max_tokens'
                : res.stop_reason === 'refusal'
                  ? 'refusal'
                  : 'other',
        usage: { input_tokens: res.usage.input_tokens, output_tokens: res.usage.output_tokens },
        model: res.model,
        raw_content: res.content,
      };
    },
  };
}

function toAnthropic(m: LlmMessage): Anthropic.MessageParam {
  if (m.role === 'assistant' && m.raw?.provider === 'anthropic') {
    return { role: 'assistant', content: m.raw.content as Anthropic.ContentBlockParam[] };
  }
  const content: Anthropic.ContentBlockParam[] = m.content.map((b) => {
    if (b.type === 'text') return { type: 'text', text: b.text };
    if (b.type === 'tool_call') return { type: 'tool_use', id: b.id, name: b.name, input: b.args ?? {} };
    return {
      type: 'tool_result',
      tool_use_id: b.id,
      content: typeof b.result === 'string' ? b.result : JSON.stringify(b.result),
      ...(b.is_error ? { is_error: true } : {}),
    };
  });
  return { role: m.role, content };
}
