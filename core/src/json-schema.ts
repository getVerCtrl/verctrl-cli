import { z } from 'zod';
import { AgentLock, Config, RulesFile, WorldLock } from './schemas.js';

/** JSON Schema for each file verCtrl reads or writes (published in oss/core/schemas/). */
export function jsonSchemas(): Record<string, unknown> {
  const s = (schema: z.ZodType, id: string, title: string) => ({
    $id: `https://verctrl.com/schemas/${id}.schema.json`,
    title,
    ...z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }),
  });
  return {
    'agent-lock': s(AgentLock, 'agent-lock', 'agent.lock v1'),
    'world-lock': s(WorldLock, 'world-lock', 'world.lock v1'),
    config: s(Config, 'config', '.verctrl/config.yaml v1'),
    rules: s(RulesFile, 'rules', '.verctrl/rules.yaml v1'),
  };
}
