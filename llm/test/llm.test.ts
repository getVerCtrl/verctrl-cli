import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  anthropicProvider,
  BudgetExceededError,
  callCost,
  googleProvider,
  hasCredentials,
  LlmClient,
  type LlmRequest,
  memoryCache,
  openaiProvider,
  ReplayMissError,
  registerScriptedModel,
  requestHash,
  resolveModel,
} from '../src/index.js';

let calls = 0;
registerScriptedModel('echo', (req) => {
  calls++;
  const last = req.messages.at(-1)?.content[0];
  return {
    text: last?.type === 'text' ? `echo:${last.text}` : 'echo',
    tool_calls: [],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1000, output_tokens: 1000 },
    model: req.model,
  };
});
let jsonAttempts = 0;
registerScriptedModel('json-flaky', () => {
  jsonAttempts++;
  return {
    text: jsonAttempts === 1 ? 'sure! {"verdict": "maybe"}' : '{"verdict": "pass"}',
    tool_calls: [],
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 10 },
    model: 'json-flaky',
  };
});

const req = (text: string, extra: Partial<LlmRequest> = {}): LlmRequest => ({
  provider: 'fixture',
  model: 'echo',
  messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  ...extra,
});

describe('LlmClient', () => {
  it('caches by content hash: a rerun costs zero model calls', async () => {
    const cache = memoryCache();
    const a = new LlmClient({ cache });
    const before = calls;
    await a.complete(req('hi'));
    const b = new LlmClient({ cache });
    const r = await b.complete(req('hi', { purpose: 'judge' }));
    expect(calls - before).toBe(1);
    expect(r.cached).toBe(true);
    expect(b.stats).toMatchObject({ calls: 0, cached_calls: 1, cost_usd: 0 });
  });

  it('treats different samples as different requests (noise baseline)', async () => {
    const c = new LlmClient({ cache: memoryCache() });
    const before = calls;
    await c.complete(req('x', { sample: 'B1' }));
    await c.complete(req('x', { sample: 'B2' }));
    expect(calls - before).toBe(2);
  });

  it('shares one call between identical concurrent requests', async () => {
    const c = new LlmClient({ cache: memoryCache() });
    const before = calls;
    await Promise.all([c.complete(req('same')), c.complete(req('same')), c.complete(req('same'))]);
    expect(calls - before).toBe(1);
  });

  it('accounts cost from the price table', async () => {
    registerScriptedModel('model-a', () => ({
      text: 'ok',
      tool_calls: [],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
      model: 'model-a',
    }));
    const c = new LlmClient();
    await c.complete(req('p', { model: 'model-a' }));
    expect(c.stats.cost_usd).toBeCloseTo(6);
    expect(c.records[0]).toMatchObject({
      provider: 'fixture',
      model: 'model-a',
      priced: true,
      cached: false,
    });
  });

  it('stops at the budget', async () => {
    const c = new LlmClient({ budgetUsd: 1 });
    registerScriptedModel('pricey', () => ({
      text: '',
      tool_calls: [],
      stop_reason: 'end_turn',
      usage: { input_tokens: 0, output_tokens: 0 },
      model: 'pricey',
    }));
    c.stats.cost_usd = 1;
    await expect(c.complete(req('b'))).rejects.toBeInstanceOf(BudgetExceededError);
  });

  it('replay mode refuses live calls', async () => {
    const c = new LlmClient({ mode: 'replay', cache: memoryCache() });
    await expect(c.complete(req('never'))).rejects.toBeInstanceOf(ReplayMissError);
  });

  it('completeJson validates and retries once', async () => {
    const c = new LlmClient();
    const { value } = await c.completeJson(
      req('judge', { model: 'json-flaky' }),
      z.object({ verdict: z.enum(['pass', 'fail']) }),
    );
    expect(value.verdict).toBe('pass');
    expect(jsonAttempts).toBe(2);
  });
});

describe('callCost', () => {
  it('prices cached input at the cached rate, the rest at the input rate', () => {
    const price = { input: 1.5, output: 7.5, cached: 0.15 };
    expect(callCost({ input_tokens: 1e6, output_tokens: 0 }, price)).toBeCloseTo(1.5);
    expect(callCost({ input_tokens: 1e6, output_tokens: 1e6, cached_input_tokens: 8e5 }, price)).toBeCloseTo(
      0.2 * 1.5 + 0.8 * 0.15 + 7.5,
    );
    // No cached rate: cached tokens cost the same as input.
    expect(
      callCost({ input_tokens: 1e6, output_tokens: 0, cached_input_tokens: 5e5 }, { input: 1, output: 1 }),
    ).toBe(1);
  });
});

describe('resolveModel', () => {
  it('takes name, then name_env, then role env, then defaults; never defaults the agent', () => {
    expect(resolveModel({ provider: 'openai', name: 'x', params: {} }, 'agent').model).toBe('x');
    expect(
      resolveModel({ provider: 'openai', name_env: 'M', params: {} }, 'agent', 'anthropic', { M: 'y' }).model,
    ).toBe('y');
    expect(resolveModel(undefined, 'judge', 'anthropic', { VERCTRL_JUDGE_MODEL: 'z' }).model).toBe('z');
    expect(resolveModel(undefined, 'judge', 'anthropic', {}).model).toBe('claude-opus-5-5');
    // Generated tools default to the cheapest model; the judge and the simulated customer do not.
    expect(resolveModel(undefined, 'judge', 'google', {}).model).toBe('gemini-3.8-flash');
    expect(resolveModel(undefined, 'counterparty', 'google', {}).model).toBe('gemini-3.8-flash');
    expect(resolveModel(undefined, 'generated_twin', 'google', {}).model).toBe('gemini-3.5-flash-lite');
    expect(resolveModel(undefined, 'generated_twin', 'anthropic', {}).model).toBe('claude-haiku-5-5');
    expect(resolveModel(undefined, 'counterparty', 'google', { VERCTRL_SIM_MODEL: 'm' }).model).toBe('m');
    expect(() =>
      resolveModel({ provider: 'anthropic', name_env: 'AGENT_MODEL', params: {} }, 'agent', 'anthropic', {}),
    ).toThrow(/set AGENT_MODEL/);
  });
});

describe('provider mappings (local fake server, no network)', () => {
  let server: Server;
  let base = '';
  const bodies: { path: string; body: Record<string, unknown> }[] = [];
  /** Status codes the next requests fail with. */
  const failNext: number[] = [];
  /** Messages to refuse the next requests with (400). */
  const refuse: string[] = [];
  const read = (r: IncomingMessage) =>
    new Promise<string>((res) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => res(d));
    });

  beforeAll(async () => {
    server = createServer(async (rq, rs) => {
      const body = JSON.parse(await read(rq)) as Record<string, unknown>;
      bodies.push({ path: rq.url ?? '', body });
      if (failNext.length) {
        rs.statusCode = failNext.shift()!;
        rs.setHeader('content-type', 'application/json');
        rs.end(
          JSON.stringify({ error: { code: rs.statusCode, message: 'try later', status: 'UNAVAILABLE' } }),
        );
        return;
      }
      rs.setHeader('content-type', 'application/json');
      if (refuse.length) {
        rs.statusCode = 400;
        rs.end(JSON.stringify({ error: { message: refuse.shift(), type: 'invalid_request_error' } }));
      } else if (rq.url?.includes('/responses')) {
        rs.end(
          JSON.stringify({
            id: 'resp_1',
            object: 'response',
            model: body.model,
            status: 'completed',
            output: [
              { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'sealed' },
              {
                type: 'function_call',
                id: 'fc_1',
                call_id: 'call_9',
                name: 'get_order',
                arguments: '{"id":"2231"}',
                status: 'completed',
              },
            ],
            usage: { input_tokens: 9, input_tokens_details: { cached_tokens: 2 }, output_tokens: 40 },
          }),
        );
      } else if (rq.url?.includes(':generateContent')) {
        rs.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: { name: 'search_products', args: { q: 'shoes' } },
                      thoughtSignature: 'sig-2',
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 20,
              candidatesTokenCount: 4,
              thoughtsTokenCount: 30,
              cachedContentTokenCount: 8,
            },
          }),
        );
      } else if (rq.url?.includes('/messages')) {
        rs.end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [
              { type: 'text', text: 'Checking.' },
              { type: 'tool_use', id: 'tu_1', name: 'get_order', input: { id: '2231' } },
            ],
            stop_reason: 'tool_use',
            usage: { input_tokens: 12, output_tokens: 7 },
          }),
        );
      } else {
        rs.end(
          JSON.stringify({
            id: 'c1',
            object: 'chat.completion',
            created: 0,
            model: body.model,
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'get_order', arguments: '{"id":"2231"}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          }),
        );
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const conversation: LlmRequest = {
    provider: 'anthropic',
    model: 'any-model',
    system: 'You are a shop assistant.',
    params: { temperature: 0.2 },
    tools: [
      {
        name: 'get_order',
        description: 'Look up an order',
        input_schema: { type: 'object', properties: { id: { type: 'string' } } },
      },
    ],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Where is order 2231?' }] },
      { role: 'assistant', content: [{ type: 'tool_call', id: 't0', name: 'get_order', args: { id: '1' } }] },
      {
        role: 'user',
        content: [{ type: 'tool_result', id: 't0', name: 'get_order', result: { status: 'shipped' } }],
      },
    ],
  };

  it('anthropic: maps tools and tool results, never sends temperature', async () => {
    const p = anthropicProvider({ apiKey: 'test', baseURL: base });
    const res = await p.complete(conversation);
    expect(res.tool_calls).toEqual([{ id: 'tu_1', name: 'get_order', args: { id: '2231' } }]);
    expect(res.stop_reason).toBe('tool_use');
    expect(res.usage).toEqual({ input_tokens: 12, output_tokens: 7 });
    const sent = bodies.at(-1)!.body;
    expect(sent.temperature).toBeUndefined();
    expect(sent.system).toBe('You are a shop assistant.');
    expect((sent.messages as unknown[])[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't0', content: '{"status":"shipped"}' }],
    });
  });

  it('google: replays model turns with their thought signatures, wraps list results, bills thinking', async () => {
    const p = googleProvider({ apiKey: 'test', baseUrl: base });
    const first = await p.complete({ ...conversation, provider: 'google' });
    expect(first.tool_calls).toEqual([{ id: 'call_0', name: 'search_products', args: { q: 'shoes' } }]);
    expect(first.usage).toEqual({ input_tokens: 20, output_tokens: 34, cached_input_tokens: 8 });
    expect(first.raw_content).toEqual([
      { functionCall: { name: 'search_products', args: { q: 'shoes' } }, thoughtSignature: 'sig-2' },
    ]);
    await p.complete({
      ...conversation,
      provider: 'google',
      messages: [
        ...conversation.messages,
        {
          role: 'assistant',
          content: [{ type: 'tool_call', id: 'call_0', name: 'search_products', args: { q: 'shoes' } }],
          raw: { provider: 'google', content: first.raw_content },
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', id: 'call_0', name: 'search_products', result: [{ sku: 'A1' }] }],
        },
      ],
    });
    const contents = bodies.at(-1)!.body.contents as { role: string; parts: Record<string, unknown>[] }[];
    expect(contents[3]).toEqual({
      role: 'model',
      parts: [{ functionCall: { name: 'search_products', args: { q: 'shoes' } }, thoughtSignature: 'sig-2' }],
    });
    expect(contents[4]!.parts[0]).toMatchObject({
      functionResponse: { name: 'search_products', response: { result: [{ sku: 'A1' }] } },
    });
    // The app's own turns keep their thinking; none was set here.
    expect((bodies.at(-1)!.body.generationConfig as Record<string, unknown>)?.thinkingConfig).toBeUndefined();
  });

  it('google: retries a busy provider, not a bad request', async () => {
    const p = googleProvider({ apiKey: 'test', baseUrl: base, retryDelay: 0.01 });
    const n = bodies.length;
    failNext.push(503, 429);
    expect((await p.complete({ ...conversation, provider: 'google' })).tool_calls).toHaveLength(1);
    expect(bodies.length - n).toBe(3);
    failNext.push(400);
    await expect(p.complete({ ...conversation, provider: 'google' })).rejects.toThrow(/try later/);
    expect(bodies.length - n).toBe(4);
  });

  it("google: verCtrl's own roles think at a low level; a configured level wins", async () => {
    const p = googleProvider({ apiKey: 'test', baseUrl: base });
    const thinking = () =>
      (bodies.at(-1)!.body.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig;
    await p.complete({ ...conversation, provider: 'google', purpose: 'judge' });
    expect(thinking()).toEqual({ thinkingLevel: 'LOW' });
    await p.complete({ ...conversation, provider: 'google', purpose: 'counterparty' });
    expect(thinking()).toEqual({ thinkingLevel: 'LOW' });
    await p.complete({
      ...conversation,
      provider: 'google',
      purpose: 'agent',
      params: { thinking_level: 'high' },
    });
    expect(thinking()).toEqual({ thinkingLevel: 'HIGH' });
  });

  it('other services: Chat Completions, tool calls both ways, the setting name each one takes', async () => {
    const p = openaiProvider({ apiKey: 'test' });
    const req = {
      ...conversation,
      provider: 'openai-compatible' as const,
      base_url: `${base}/v1`,
      max_tokens: 50,
    };
    const res = await p.complete(req);
    expect(res.tool_calls).toEqual([{ id: 'call_1', name: 'get_order', args: { id: '2231' } }]);
    const sent = bodies.at(-1)!.body;
    expect(bodies.at(-1)!.path).toBe('/v1/chat/completions');
    expect(sent.temperature).toBe(0.2);
    expect(sent.max_tokens).toBe(50);
    expect(sent.max_completion_tokens).toBeUndefined();
    expect((sent.messages as { role: string }[]).map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    // Its own questions leave a model room to think first.
    await p.complete({ ...req, purpose: 'judge' });
    expect(bodies.at(-1)!.body.max_tokens).toBe(8050);
  });

  it('a setting the model refuses is left out or renamed, once per model', async () => {
    const p = openaiProvider({ apiKey: 'test' });
    const req = {
      ...conversation,
      provider: 'openai-compatible' as const,
      base_url: `${base}/v1`,
      max_tokens: 50,
    };
    refuse.push(
      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
      "Unsupported value: 'temperature' does not support 0.2 with this model.",
    );
    const n = bodies.length;
    await p.complete({ ...req, model: 'strict' });
    expect(bodies.length - n).toBe(3);
    expect(bodies.at(-1)!.body).toMatchObject({ max_completion_tokens: 50 });
    expect(bodies.at(-1)!.body.temperature).toBeUndefined();
    await p.complete({ ...req, model: 'strict' });
    expect(bodies.length - n).toBe(4);
    expect(bodies.at(-1)!.body.temperature).toBeUndefined();
    // Anything else wrong with the request is still an error.
    refuse.push('The model `strict` does not exist');
    await expect(p.complete({ ...req, model: 'strict' })).rejects.toThrow(/does not exist/);
  });

  it('openai: the Responses API, nothing stored, reasoning handed back as it came', async () => {
    const p = openaiProvider({ apiKey: 'test', baseURL: `${base}/v1` });
    const req = { ...conversation, provider: 'openai' as const, model: 'gpt-9', max_tokens: 100 };
    const res = await p.complete(req);
    expect(bodies.at(-1)!.path).toBe('/v1/responses');
    const sent = bodies.at(-1)!.body;
    expect(sent).toMatchObject({
      store: false,
      instructions: 'You are a shop assistant.',
      max_output_tokens: 100,
      include: ['reasoning.encrypted_content'],
    });
    expect(sent.reasoning).toBeUndefined();
    expect((sent.input as { type?: string; role?: string }[]).map((i) => i.type ?? i.role)).toEqual([
      'user',
      'function_call',
      'function_call_output',
    ]);
    expect(res).toMatchObject({
      text: '',
      tool_calls: [{ id: 'call_9', name: 'get_order', args: { id: '2231' } }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 9, output_tokens: 40, cached_input_tokens: 2 },
    });
    await p.complete({
      ...req,
      purpose: 'judge',
      messages: [
        ...req.messages,
        { role: 'assistant', content: [], raw: { provider: 'openai', content: res.raw_content } },
      ],
    });
    expect((bodies.at(-1)!.body.input as unknown[]).slice(3)).toEqual(res.raw_content);
    expect(bodies.at(-1)!.body.reasoning).toEqual({ effort: 'low' });
  });
});

describe('answers in JSON', () => {
  it('asks a service for the shape, does without where it is refused, and says which field was wrong', async () => {
    const seen: LlmRequest[] = [];
    const replies = ['{"ok": "yes"}', '{"ok": true}'];
    const client = new LlmClient({
      providers: {
        openai: {
          complete: async (req) => {
            seen.push(req);
            return {
              text: replies.shift() ?? '',
              tool_calls: [],
              stop_reason: 'end_turn',
              usage: { input_tokens: 1, output_tokens: 1 },
              model: 'm',
            };
          },
        },
      },
    });
    const req: LlmRequest = { provider: 'openai', model: 'm', messages: [], purpose: 'judge' };
    const { value } = await client.completeJson(req, z.object({ ok: z.boolean() }));
    expect(value).toEqual({ ok: true });
    expect(seen[0]!.answer_schema).toMatchObject({ type: 'object', required: ['ok'] });
    expect(JSON.stringify(seen[1]!.messages.at(-1))).toMatch(/ok: /);
    // Asking for a shape changes no cache key.
    expect(requestHash({ ...req, answer_schema: { type: 'object' } })).toBe(requestHash(req));
  });
});

describe('services', () => {
  const app = { model: 'llama-4', base_url: 'https://api.groq.com/openai/v1' };
  it("an app at another service gets its own model for verCtrl's roles, at the same address", () => {
    expect(resolveModel(undefined, 'judge', 'openai-compatible', {}, app)).toMatchObject({
      provider: 'openai-compatible',
      ...app,
    });
    // A judge chosen in the config stays where the config says.
    expect(
      resolveModel({ provider: 'anthropic', params: {} }, 'judge', 'openai-compatible', {}, app).base_url,
    ).toBeUndefined();
    expect(() => resolveModel(undefined, 'judge', 'openai-compatible', {})).toThrow(/no model id/);
  });

  it('asks for the key of the service, and never gives it the OpenAI one', async () => {
    expect(hasCredentials('openai-compatible', { OPENAI_API_KEY: 'x' }, '', app.base_url)).toBe(false);
    expect(hasCredentials('openai-compatible', { GROQ_API_KEY: 'x' }, '', app.base_url)).toBe(true);
    expect(hasCredentials('openai-compatible', {}, '', 'http://localhost:11434/v1')).toBe(true);
    const before = process.env.GROQ_API_KEY;
    delete process.env.GROQ_API_KEY;
    try {
      await expect(
        new LlmClient().complete({ provider: 'openai-compatible', ...app, messages: [], purpose: 'judge' }),
      ).rejects.toThrow(/api\.groq\.com key.*set GROQ_API_KEY/);
    } finally {
      if (before) process.env.GROQ_API_KEY = before;
    }
  });
});
