import { type Content, GoogleGenAI, type Part, ThinkingLevel } from '@google/genai';
import type { LlmRequest, LlmResponse, ProviderClient } from '../types.js';

/**
 * Google Gemini API via @google/genai.
 *
 * Model turns are replayed with their raw parts: Gemini 3 models attach a thought signature to each
 * function call and reject the next request (400) if it is missing. A function response must be an
 * object, so a list or a plain value is wrapped as { result }. Thinking tokens are billed as output.
 *
 * verCtrl's own roles (judge, simulated customer, generated tools) think at a low level: they read a
 * short conversation and answer in JSON, and full thinking made them most of a rehearsal's cost.
 * The app under test keeps its own settings; `params.thinking_level` overrides either way.
 */
const OWN_ROLES = new Set(['judge', 'counterparty', 'generated_twin', 'made_up_customers']);
const LEVELS: Record<string, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

export function thinkingLevelFor(req: Pick<LlmRequest, 'purpose' | 'params'>): ThinkingLevel | undefined {
  const set = req.params?.thinking_level;
  if (typeof set === 'string' && LEVELS[set]) return LEVELS[set];
  return req.purpose && OWN_ROLES.has(req.purpose) ? ThinkingLevel.LOW : undefined;
}

export function googleProvider(
  opts: { apiKey?: string; baseUrl?: string; retryDelay?: number } = {},
): ProviderClient {
  let ai: GoogleGenAI | null = null;
  const get = () => {
    ai ??= new GoogleGenAI({
      // || not ??: a key left empty in an env file (GOOGLE_API_KEY=) counts as unset.
      apiKey: opts.apiKey || process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '',
      // Unlike the other SDKs, this one retries only when asked: a busy moment (429, 5xx) must not end a run.
      httpOptions: {
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        retryOptions: { attempts: 5, initialDelay: opts.retryDelay ?? 1, maxDelay: 20 },
      },
    });
    return ai;
  };
  return {
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const contents: Content[] = req.messages.map((m) =>
        m.role === 'assistant' && m.raw?.provider === 'google' && Array.isArray(m.raw.content)
          ? { role: 'model', parts: m.raw.content as Part[] }
          : {
              role: m.role === 'assistant' ? 'model' : 'user',
              parts: m.content.map((b) => {
                if (b.type === 'text') return { text: b.text };
                if (b.type === 'tool_call')
                  return {
                    functionCall: { id: b.id, name: b.name, args: (b.args ?? {}) as Record<string, unknown> },
                  };
                return {
                  functionResponse: {
                    id: b.id,
                    name: b.name,
                    response: (b.result && typeof b.result === 'object' && !Array.isArray(b.result)
                      ? b.result
                      : { result: b.result }) as Record<string, unknown>,
                  },
                };
              }),
            },
      );
      const params = req.params ?? {};
      const thinkingLevel = thinkingLevelFor(req);
      const res = await get().models.generateContent({
        model: req.model,
        contents,
        config: {
          ...(req.system ? { systemInstruction: req.system } : {}),
          ...(typeof params.temperature === 'number' ? { temperature: params.temperature } : {}),
          ...(req.max_tokens ? { maxOutputTokens: req.max_tokens } : {}),
          ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
          ...(req.tools?.length
            ? {
                tools: [
                  {
                    functionDeclarations: req.tools.map((t) => ({
                      name: t.name,
                      description: t.description ?? '',
                      parametersJsonSchema: t.input_schema,
                    })),
                  },
                ],
              }
            : {}),
        },
      });
      const calls = res.functionCalls ?? [];
      const parts = res.candidates?.[0]?.content?.parts;
      const finish = res.candidates?.[0]?.finishReason;
      return {
        text: res.text ?? '',
        tool_calls: calls.map((c, i) => ({
          id: c.id ?? `call_${i}`,
          name: c.name ?? '',
          args: c.args ?? {},
        })),
        stop_reason: calls.length ? 'tool_use' : finish === 'MAX_TOKENS' ? 'max_tokens' : 'end_turn',
        usage: {
          input_tokens: res.usageMetadata?.promptTokenCount ?? 0,
          output_tokens:
            (res.usageMetadata?.candidatesTokenCount ?? 0) + (res.usageMetadata?.thoughtsTokenCount ?? 0),
          ...(res.usageMetadata?.cachedContentTokenCount
            ? { cached_input_tokens: res.usageMetadata.cachedContentTokenCount }
            : {}),
        },
        model: req.model,
        ...(parts?.length ? { raw_content: parts } : {}),
      };
    },
  };
}
