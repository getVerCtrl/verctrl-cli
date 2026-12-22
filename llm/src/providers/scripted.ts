import type { LlmRequest, LlmResponse, ProviderClient } from '../types.js';

/**
 * The `fixture` provider: deterministic, in-process simulated models. Used by the demo fixture and
 * tests so they run without network or keys. Reports always label these runs as simulated models.
 */
export type ScriptedModel = (req: LlmRequest) => LlmResponse | Promise<LlmResponse>;

const registry = new Map<string, ScriptedModel>();

export function registerScriptedModel(name: string, model: ScriptedModel): void {
  registry.set(name, model);
}

export function scriptedProvider(): ProviderClient {
  return {
    async complete(req) {
      const model = registry.get(req.model);
      if (!model)
        throw new Error(`no simulated model named "${req.model}" is registered for provider "fixture"`);
      return model(req);
    },
  };
}

/** Rough token estimate for simulated models: 4 characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
