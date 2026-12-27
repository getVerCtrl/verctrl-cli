import { describe, expect, it } from 'vitest';
import { modelsInSource, parseModelArg } from '../src/models.js';

const GROQ = 'https://api.groq.com/openai/v1';
const ROUTER = 'https://openrouter.ai/api/v1';

describe('naming any model on the command line', () => {
  it('a service in front says where the model runs', () => {
    expect(parseModelArg('groq/llama-4-70b', 'openai')).toEqual({
      provider: 'openai-compatible',
      name: 'llama-4-70b',
      base_url: GROQ,
    });
    expect(parseModelArg('groq/openai/gpt-oss-120b', 'anthropic')?.name).toBe('openai/gpt-oss-120b');
    expect(parseModelArg('ollama/gemma4', 'google')?.base_url).toMatch(/localhost/);
    expect(parseModelArg('openrouter/z-ai/glm-6', 'google')).toMatchObject({
      name: 'z-ai/glm-6',
      base_url: ROUTER,
    });
  });

  it('a bare name goes to its own company, and is never sent to somebody else', () => {
    expect(parseModelArg('claude-x-9', 'openai')).toEqual({ provider: 'anthropic', name: 'claude-x-9' });
    expect(parseModelArg('llama-4-70b', 'openai')).toBeNull();
    expect(parseModelArg('gemma-4', 'anthropic')).toBeNull();
    expect(parseModelArg('my-tuned-model', 'openai')).toEqual({ provider: 'openai', name: 'my-tuned-model' });
  });

  it('from a service: its own models stay there, the big three do not', () => {
    expect(parseModelArg('llama-5', 'openai-compatible', GROQ)).toEqual({
      provider: 'openai-compatible',
      name: 'llama-5',
    });
    expect(parseModelArg('openai/gpt-oss-120b', 'openai-compatible', GROQ)?.provider).toBe(
      'openai-compatible',
    );
    expect(parseModelArg('gpt-9', 'openai-compatible', GROQ)?.provider).toBe('openai');
    // A server of your own may serve any name.
    expect(parseModelArg('gpt-9', 'openai-compatible', 'http://localhost:4000')?.provider).toBe(
      'openai-compatible',
    );
  });

  it('on a router, a name with its company in front is one of its models', () => {
    for (const arg of ['anthropic/claude-x-9', 'openrouter/anthropic/claude-x-9', 'mistralai/mistral-9'])
      expect(parseModelArg(arg, 'openai-compatible', ROUTER)).toEqual({
        provider: 'openai-compatible',
        name: arg.replace('openrouter/', ''),
        base_url: ROUTER,
      });
  });

  it('finds the service in the code', () => {
    const src =
      "import { generateText } from 'ai';\nimport { cerebras } from '@ai-sdk/cerebras';\nexport const m = cerebras('llama-4-70b');";
    expect(modelsInSource(src, 'a.ts')[0]).toMatchObject({
      provider: 'openai-compatible',
      base_url: 'https://api.cerebras.ai/v1',
    });
  });
});
