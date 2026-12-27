import { z } from 'zod';
import { RULE_CLASSES } from './taxonomy.js';

export const PROVIDERS = ['anthropic', 'openai', 'google', 'openai-compatible', 'fixture'] as const;
export const Provider = z.enum(PROVIDERS);
export type Provider = z.infer<typeof Provider>;

const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'expected sha256:<64 hex>');
const nullableHash = hash.nullable();

/**
 * A model reference in config. The name is the first of: `name`; the env var `name_env`; the model written in
 * the source file `from` (the `nth` one there), so a switch in the code is seen as a change.
 */
export const ModelRef = z.object({
  provider: Provider,
  name: z.string().optional(),
  name_env: z.string().optional(),
  from: z.string().optional(),
  nth: z.number().int().positive().optional(),
  base_url: z.string().optional(),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type ModelRef = z.infer<typeof ModelRef>;

export const TWIN_KINDS = ['replay', 'custom', 'sandbox', 'stateful', 'generated'] as const;
export const TwinKind = z.enum(TWIN_KINDS);
export type TwinKind = z.infer<typeof TwinKind>;

export const NoiseMode = z.enum(['full', 'sample', 'off']);
export const GateMode = z.enum(['no-regressions', 'no-required-failures', 'report-only']);
export type GateMode = z.infer<typeof GateMode>;
export const TraceFormat = z.enum(['otel', 'langfuse', 'langsmith', 'chat']);
export type TraceFormat = z.infer<typeof TraceFormat>;

/** `.verctrl/config.yaml` v1 (SPEC section 7). Human-edited. */
export const Config = z.object({
  version: z.literal(1),
  agent: z.string().min(1),
  runtime: z
    .object({
      kind: z.enum(['anthropic-tools', 'openai-chat', 'http']),
      start: z.string().optional(),
      turn_url: z.string().optional(),
      health_url: z.string().optional(),
      tools: z.enum(['proxy', 'returned']).default('returned'),
    })
    .refine((r) => r.kind !== 'http' || (r.start && r.turn_url), {
      message: 'http runtime needs start and turn_url',
    }),
  components: z.object({
    model: ModelRef,
    prompt: z.array(z.string()).default([]),
    tools: z.array(z.string()).default([]),
    knowledge: z.array(z.object({ path: z.string(), id: z.string().optional() })).default([]),
    context: z.array(z.string()).default([]),
    config: z.record(z.string(), z.unknown()).default({}),
    deps: z.string().optional(),
    /** Source files that call a model: a change in them, or in any model they name, is a change to the app. */
    code: z.array(z.string()).optional(),
  }),
  traces: z.object({ format: TraceFormat, path: z.string() }).optional(),
  world: z
    .object({
      twins: z.record(z.string(), TwinKind).default({}),
      sandbox: z.record(z.string(), z.string()).default({}),
      generated_fallback: z.boolean().default(true),
    })
    .default({ twins: {}, sandbox: {}, generated_fallback: true }),
  eval: z
    .object({
      episodes: z.number().int().positive().default(200),
      noise: NoiseMode.default('full'),
      noise_max: z.number().min(0).max(1).default(0.1),
      gate: GateMode.default('no-regressions'),
      judge: ModelRef.optional(),
      counterparty: ModelRef.optional(),
      budget_usd: z.number().nonnegative().default(5),
      concurrency: z.number().int().positive().default(8),
      timeout_s: z.number().positive().default(120),
      max_turns: z.number().int().positive().default(8),
    })
    .default({
      episodes: 200,
      noise: 'full',
      noise_max: 0.1,
      gate: 'no-regressions',
      budget_usd: 5,
      concurrency: 8,
      timeout_s: 120,
      max_turns: 8,
    }),
  scenarios: z.object({ commit: z.boolean().default(false) }).default({ commit: false }),
});
export type Config = z.infer<typeof Config>;

/** `agent.lock` v1 (SPEC section 7). Written by the CLI only. */
export const AgentLock = z.object({
  version: z.literal(1),
  agent: z.string(),
  model: z.object({
    provider: Provider,
    name: z.string(),
    pinned_at: z.string(),
    params: z.record(z.string(), z.unknown()).default({}),
  }),
  prompt: z.object({
    system: nullableHash,
    version: z.string(),
    files: z.array(z.object({ path: z.string(), hash })).default([]),
  }),
  tools: z.array(z.object({ name: z.string(), version: z.string(), schema: hash })).default([]),
  knowledge: z.array(z.object({ id: z.string(), documents: z.number().int(), snapshot: hash })).default([]),
  context: z.object({ policies: z.array(z.object({ name: z.string(), hash })).default([]) }),
  config: z.record(z.string(), z.unknown()).default({}),
  deps: z.object({ lockfile: nullableHash }),
  evals: z.object({ rules: z.number().int(), hash: nullableHash }),
  /** The app's own files that call a model, and the models each one names. Left out when none are listed. */
  code: z.array(z.object({ path: z.string(), hash, models: z.array(z.string()).default([]) })).optional(),
});
export type AgentLock = z.infer<typeof AgentLock>;

/** `world.lock` v1 (SPEC section 7). */
export const WorldLock = z.object({
  version: z.literal(1),
  world: z.string(),
  agent: z.string(),
  parent: z.string().nullable(),
  /** The day it was built (YYYY-MM-DD): made-up tools take it as today. */
  built_on: z.string().optional(),
  scenarios: z.object({ count: z.number().int(), from_incidents: z.number().int(), index: nullableHash }),
  tool_twins: z
    .array(
      z.object({
        name: z.string(),
        kind: TwinKind,
        schema: hash.optional(),
        source: hash.optional(),
        model: hash.optional(),
        url: z.string().optional(),
      }),
    )
    .default([]),
  counterparty: z.object({ kind: z.literal('simulated'), prompt: hash, model: z.string() }),
  verifiers: z.object({ count: z.number().int(), index: nullableHash }),
  calibration: z.object({
    calibrated_at: z.string().nullable(),
    error: z.number().nullable(),
    window_weeks: z.number().nullable(),
    method: z.string().nullable(),
  }),
});
export type WorldLock = z.infer<typeof WorldLock>;

export const Severity = z.enum(['required', 'warn']);
export const RuleClassSchema = z.enum(RULE_CLASSES);

/** One rule in `.verctrl/rules.yaml`: the plain-English text and its compiled verifier. */
export const Rule = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*$/),
  text: z.string().min(3),
  kind: z.enum(['deterministic', 'judge']),
  severity: Severity.default('required'),
  class: RuleClassSchema.default('other'),
  version: z.number().int().positive().default(1),
  compiled: z.record(z.string(), z.unknown()),
  examples: z
    .object({
      pass: z.array(z.string()).default([]),
      fail: z.array(z.string()).default([]),
      confirmed: z.boolean().default(false),
    })
    .optional(),
  history: z.array(z.object({ version: z.number().int(), text: z.string(), at: z.string() })).default([]),
});
export type Rule = z.infer<typeof Rule>;

export const RulesFile = z.object({ version: z.literal(1), rules: z.array(Rule).default([]) });
export type RulesFile = z.infer<typeof RulesFile>;
