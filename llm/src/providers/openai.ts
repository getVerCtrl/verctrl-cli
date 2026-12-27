import OpenAI from 'openai';
import { isAzure, keyNameFor } from '../services.js';
import type { LlmRequest, LlmResponse, ProviderClient } from '../types.js';
import { isOwnRole, outputLimit } from './own-roles.js';

/**
 * OpenAI and everything that speaks like it.
 *
 * OpenAI's own models are called through the Responses API: from GPT-5.4 on, Chat Completions refuses tools unless
 * reasoning is off, and some models refuse them altogether. Every other service (`base_url`) gets Chat Completions, which
 * is what they all offer. Nothing is stored at OpenAI: reasoning comes back encrypted and is handed over again.
 *
 * Models differ in the settings they take. One that is refused by name is left out, or spelled the other way, and the
 * call is made again; the model's answer to that is remembered for the rest of the run.
 */
type Body = Record<string, unknown>;

/** What to change after a 400 or 422 that names a setting; null when it is about something else. */
function without(body: Body, message: string): Body | null {
  const named = (k: string) => new RegExp(`(^|[^\\w])${k}([^\\w]|$)`, 'i').test(message);
  const drop = (k: string) => {
    const { [k]: _gone, ...rest } = body;
    return rest;
  };
  const swap = (from: string, to: string) => ({ ...drop(from), [to]: body[from] });
  if ('max_tokens' in body && named('max_tokens')) return swap('max_tokens', 'max_completion_tokens');
  if ('max_completion_tokens' in body && named('max_completion_tokens'))
    return swap('max_completion_tokens', 'max_tokens');
  if ('temperature' in body && named('temperature')) return drop('temperature');
  if ('reasoning_effort' in body && /reasoning/i.test(message)) return drop('reasoning_effort');
  if ('response_format' in body && /response_format|json_?schema|structured output/i.test(message))
    return drop('response_format');
  if ('text' in body && /text\.format|json_?schema|structured output/i.test(message)) return drop('text');
  if ('include' in body && /encrypted/i.test(message)) return drop('include');
  if ('reasoning' in body && /reasoning/i.test(message)) return drop('reasoning');
  return null;
}

const KNOBS = ['max_tokens', 'max_completion_tokens', 'temperature', 'reasoning', 'include', 'format'];

export function openaiProvider(opts: { apiKey?: string; baseURL?: string } = {}): ProviderClient {
  const clients = new Map<string, OpenAI>();
  /** Per model: the settings it was found to take, as a list of changes to replay. */
  const learned = new Map<string, string[]>();
  const get = (baseURL?: string) => {
    const url = baseURL ?? opts.baseURL ?? '';
    let c = clients.get(url);
    if (!c) {
      const name = keyNameFor(baseURL);
      // A well-known service gets its own key and never the OpenAI one.
      const key = opts.apiKey || (name ? process.env[name] : process.env.OPENAI_API_KEY) || 'unset';
      c = new OpenAI({ maxRetries: 4, apiKey: key, ...(url ? { baseURL: url } : {}) });
      clients.set(url, c);
    }
    return c;
  };

  async function send<T>(id: string, first: Body, call: (b: Body) => Promise<T>): Promise<T> {
    let body = first;
    for (const message of learned.get(id) ?? []) body = without(body, message) ?? body;
    for (let i = 0; ; i++) {
      try {
        return await call(body);
      } catch (e) {
        const status = (e as { status?: number }).status;
        const message = e instanceof Error ? e.message : String(e);
        const next = (status === 400 || status === 422) && i < KNOBS.length ? without(body, message) : null;
        if (!next) throw e;
        learned.set(id, [...(learned.get(id) ?? []), message]);
        body = next;
      }
    }
  }

  return {
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const client = get(req.base_url);
      const id = `${req.base_url ?? ''} ${req.model}`;
      if (req.provider === 'openai' && !req.base_url)
        return fromResponses(
          await send(id, responsesBody(req), (b) =>
            client.responses.create(b as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming),
          ),
        );
      return fromChat(
        await send(id, chatBody(req), (b) =>
          client.chat.completions.create(b as unknown as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming),
        ),
      );
    },
  };
}

const asText = (v: unknown) => (typeof v === 'string' ? v : (JSON.stringify(v) ?? ''));

/** Models that think before they answer, by OpenAI's names. */
const THINKS = /^(gpt-([5-9]|\d\d)|o\d)/i;

function responsesBody(req: LlmRequest): Body {
  const input: unknown[] = [];
  for (const m of req.messages) {
    if (m.role === 'assistant' && m.raw?.provider === 'openai' && Array.isArray(m.raw.content)) {
      input.push(...m.raw.content);
      continue;
    }
    for (const b of m.content) {
      if (b.type === 'text') input.push({ role: m.role, content: b.text });
      else if (b.type === 'tool_call')
        input.push({
          type: 'function_call',
          call_id: b.id,
          name: b.name,
          arguments: JSON.stringify(b.args ?? {}),
        });
      else input.push({ type: 'function_call_output', call_id: b.id, output: asText(b.result) });
    }
  }
  const params = req.params ?? {};
  const effort =
    typeof params.reasoning_effort === 'string'
      ? params.reasoning_effort
      : isOwnRole(req) && THINKS.test(req.model)
        ? 'low'
        : undefined;
  const limit = outputLimit(req);
  return {
    model: req.model,
    input,
    store: false,
    ...(THINKS.test(req.model) ? { include: ['reasoning.encrypted_content'] } : {}),
    ...(req.system ? { instructions: req.system } : {}),
    ...(typeof params.temperature === 'number' ? { temperature: params.temperature } : {}),
    ...(effort ? { reasoning: { effort } } : {}),
    ...(limit ? { max_output_tokens: limit } : {}),
    ...(req.answer_schema
      ? {
          text: { format: { type: 'json_schema', name: 'answer', schema: req.answer_schema, strict: false } },
        }
      : {}),
    ...(req.tools?.length
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            name: t.name,
            description: t.description ?? '',
            parameters: t.input_schema,
            strict: false,
          })),
        }
      : {}),
  };
}

function fromResponses(res: OpenAI.Responses.Response): LlmResponse {
  let text = '';
  let refused = false;
  const tool_calls: LlmResponse['tool_calls'] = [];
  for (const item of res.output) {
    if (item.type === 'function_call')
      tool_calls.push({ id: item.call_id, name: item.name, args: safeJson(item.arguments) });
    else if (item.type === 'message')
      for (const c of item.content) {
        if (c.type === 'output_text') text += c.text;
        else if (c.type === 'refusal') {
          refused = true;
          text += c.refusal;
        }
      }
  }
  if (res.status === 'failed') throw new Error(res.error?.message ?? 'the model failed to answer');
  const why = res.incomplete_details?.reason;
  const cached = res.usage?.input_tokens_details?.cached_tokens;
  return {
    text,
    tool_calls,
    stop_reason:
      why === 'max_output_tokens'
        ? 'max_tokens'
        : refused || why === 'content_filter'
          ? 'refusal'
          : tool_calls.length
            ? 'tool_use'
            : 'end_turn',
    usage: {
      input_tokens: res.usage?.input_tokens ?? 0,
      output_tokens: res.usage?.output_tokens ?? 0,
      ...(cached ? { cached_input_tokens: cached } : {}),
    },
    model: res.model,
    raw_content: res.output,
  };
}

/** Reasoning that DeepSeek, OpenRouter and others want back with the tool calls it led to. */
const KEEP = ['reasoning_content', 'reasoning_details'] as const;

function chatBody(req: LlmRequest): Body {
  const messages: unknown[] = [];
  if (req.system) messages.push({ role: 'system', content: req.system });
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      const text = m.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      const calls = m.content.flatMap((b) =>
        b.type === 'tool_call'
          ? [
              {
                id: b.id,
                type: 'function',
                function: { name: b.name, arguments: JSON.stringify(b.args ?? {}) },
              },
            ]
          : [],
      );
      const raw = m.raw?.provider === req.provider ? (m.raw.content as Body) : {};
      messages.push({
        role: 'assistant',
        content: text || (calls.length ? null : ''),
        ...(calls.length ? { tool_calls: raw.tool_calls ?? calls } : {}),
        ...Object.fromEntries(KEEP.flatMap((k) => (raw[k] ? [[k, raw[k]]] : []))),
      });
      continue;
    }
    for (const b of m.content) {
      if (b.type === 'tool_result')
        messages.push({ role: 'tool', tool_call_id: b.id, content: asText(b.result) });
      else if (b.type === 'text') messages.push({ role: 'user', content: b.text });
    }
  }
  const params = req.params ?? {};
  const limit = outputLimit(req);
  // Most services know only the older name; some (Ollama) ignore the newer one without a word.
  const newer = isAzure(req.base_url) || req.provider === 'openai';
  return {
    model: req.model,
    messages,
    ...(typeof params.temperature === 'number' ? { temperature: params.temperature } : {}),
    ...(typeof params.reasoning_effort === 'string' ? { reasoning_effort: params.reasoning_effort } : {}),
    ...(req.answer_schema
      ? {
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'answer', schema: req.answer_schema },
          },
        }
      : {}),
    ...(limit ? { [newer ? 'max_completion_tokens' : 'max_tokens']: limit } : {}),
    ...(req.tools?.length
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description ?? '', parameters: t.input_schema },
          })),
        }
      : {}),
  };
}

function fromChat(res: OpenAI.Chat.ChatCompletion): LlmResponse {
  const choice = res.choices?.[0];
  if (!choice) {
    // Some routers answer 200 with an error inside.
    const inside = (res as unknown as { error?: { message?: string } }).error?.message;
    throw new Error(inside ?? 'the model service sent no answer');
  }
  const msg = choice.message;
  const calls = msg.tool_calls ?? [];
  const tool_calls = calls.flatMap((c, i) =>
    c.type === 'function' || (c as { function?: unknown }).function
      ? [
          {
            id: c.id || `call_${i}`,
            name: (c as OpenAI.Chat.ChatCompletionMessageFunctionToolCall).function.name,
            args: safeJson((c as OpenAI.Chat.ChatCompletionMessageFunctionToolCall).function.arguments),
          },
        ]
      : [],
  );
  const kept: Body = Object.fromEntries(
    KEEP.flatMap((k) => {
      const v = (msg as unknown as Body)[k];
      return v ? [[k, v]] : [];
    }),
  );
  // Extra fields on a call (Gemini's signature, through a gateway) must come back as they were.
  if (calls.some((c) => c.id && Object.keys(c).some((k) => !['id', 'type', 'function', 'index'].includes(k))))
    kept.tool_calls = calls;
  const cached = res.usage?.prompt_tokens_details?.cached_tokens;
  return {
    text: msg.content ?? '',
    tool_calls,
    stop_reason: tool_calls.length
      ? 'tool_use'
      : choice.finish_reason === 'length'
        ? 'max_tokens'
        : choice.finish_reason === 'content_filter'
          ? 'refusal'
          : 'end_turn',
    usage: {
      input_tokens: res.usage?.prompt_tokens ?? 0,
      output_tokens: res.usage?.completion_tokens ?? 0,
      ...(cached ? { cached_input_tokens: cached } : {}),
    },
    model: res.model,
    ...(Object.keys(kept).length ? { raw_content: kept } : {}),
  };
}

function safeJson(s: string): unknown {
  // A call without arguments comes as '' from some services.
  if (!s?.trim()) return {};
  try {
    return JSON.parse(s);
  } catch {
    return { _raw: s };
  }
}
