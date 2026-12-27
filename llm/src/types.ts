import type { Provider } from '@verctrl/core';

export type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: unknown }
  | { type: 'tool_result'; id: string; name: string; result: unknown; is_error?: boolean };

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: Block[];
  /** Provider-native assistant content, passed back unchanged to the same provider (thinking blocks etc.). */
  raw?: { provider: Provider; content: unknown };
}

export interface ToolDef {
  name: string;
  description?: string;
  /** JSON Schema of the tool input. */
  input_schema: Record<string, unknown>;
}

export interface LlmRequest {
  provider: Provider;
  model: string;
  base_url?: string;
  system?: string;
  messages: LlmMessage[];
  tools?: ToolDef[];
  max_tokens?: number;
  /** Provider params from config (temperature etc.). Providers drop what their models reject. */
  params?: Record<string, unknown>;
  /**
   * Distinguishes repeated samples of the same request (B1 vs B2 in the noise baseline).
   * Part of the cache key; never sent to the provider.
   */
  sample?: string;
  /**
   * JSON Schema the answer should follow, for services that can hold a model to it. A help, not a promise: the answer
   * is checked all the same. Not part of the cache key, the prompt says the same thing in words.
   */
  answer_schema?: Record<string, unknown>;
  /** What this call is for, for accounting: agent, judge, counterparty, generated_twin, goal, rule_compile. */
  purpose?: string;
}

export interface LlmUsage {
  input_tokens: number;
  output_tokens: number;
  /** Of input_tokens, how many the provider served from its cache (billed at a lower rate). */
  cached_input_tokens?: number;
}

export interface LlmResponse {
  text: string;
  tool_calls: { id: string; name: string; args: unknown }[];
  stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';
  usage: LlmUsage;
  model: string;
  raw_content?: unknown;
}

export interface ProviderClient {
  complete(req: LlmRequest): Promise<LlmResponse>;
}

/** Per-call record (SPEC section 6): request hash, provider, model, tokens, cost, latency. */
export interface CallRecord {
  hash: string;
  provider: Provider;
  model: string;
  purpose: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  priced: boolean;
  latency_ms: number;
  cached: boolean;
  at: string;
}
