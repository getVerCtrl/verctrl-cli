import { z } from 'zod';

const Turn = z.object({
  role: z.enum(['user', 'assistant', 'tool_call', 'tool_result']),
  content: z.string().optional(),
  tool: z
    .object({
      name: z.string(),
      call_id: z.string(),
      args: z.unknown().optional(),
      result: z.unknown().optional(),
    })
    .optional(),
  provenance: z.string().optional(),
});

export const ReportEpisode = z.object({
  scenario_id: z.string(),
  intent: z.string(),
  classification: z.enum(['worse', 'better']),
  low_confidence: z.boolean(),
  rules_broken: z.array(z.string()),
  rules_fixed: z.array(z.string()),
  evidence: z.record(z.string(), z.string()),
  what_happened: z.string(),
  /** Index in `after` of the first turn that broke a rule, when known. */
  fail_turn: z.number().nullable().default(null),
  before: z.array(Turn),
  after: z.array(Turn),
  tool_diff: z.object({ before: z.array(z.string()), after: z.array(z.string()) }),
});
export type ReportEpisode = z.infer<typeof ReportEpisode>;

/** report.json (SPEC section 13). The cloud adds a detached Ed25519 signature in report.sig. */
export const Report = z.object({
  version: z.literal(1),
  generated_at: z.string(),
  generator: z.object({ name: z.literal('verctrl'), version: z.string() }),
  run_id: z.string(),
  agent: z.string(),
  baseline: z.object({ lock: z.string(), ref: z.string().optional(), model: z.string() }),
  candidate: z.object({ lock: z.string(), ref: z.string().optional(), model: z.string() }),
  world: z.object({ id: z.string(), lock: z.string().nullable(), calibration_error: z.number().nullable() }),
  previous_world: z.object({ id: z.string(), lock: z.string().nullable() }).nullable(),
  diff: z.array(
    z.object({
      path: z.string(),
      kind: z.string(),
      before: z.unknown().optional(),
      after: z.unknown().optional(),
    }),
  ),
  change_types: z.array(z.record(z.string(), z.unknown())),
  /** True when the agent ran on verCtrl's simulated fixture models, not a real provider. */
  simulated_models: z.boolean(),
  /** Where the situations came from: real recorded chats, or made-up customers (builder cold start). */
  situations: z.enum(['recorded', 'made_up']).default('recorded'),
  settings: z.object({
    episodes: z.number(),
    seed: z.number(),
    noise: z.string(),
    noise_max: z.number(),
    noise_sample: z.object({ share: z.number(), min: z.number() }).optional(),
    gate: z.string(),
  }),
  counts: z.object({
    total: z.number(),
    same: z.number(),
    better: z.number(),
    worse: z.number(),
    noisy: z.number(),
    low_confidence: z.number(),
    unverified: z.number(),
    errors: z.number(),
  }),
  noise: z.object({ mode: z.string(), checked_scenarios: z.number(), rate: z.number().nullable() }),
  verifiers: z.array(
    z.object({
      rule_id: z.string(),
      text: z.string(),
      kind: z.string(),
      severity: z.string(),
      class: z.string(),
      same: z.number(),
      better: z.number(),
      worse: z.number(),
      noisy: z.number(),
      noise_rate: z.number().nullable(),
      unreliable: z.boolean(),
      baseline_failures: z.number(),
      candidate_failures: z.number(),
    }),
  ),
  provenance: z.record(z.string(), z.number()),
  world_effect: z
    .object({ same: z.number(), better: z.number(), worse: z.number(), scenarios: z.array(z.string()) })
    .nullable(),
  verdict: z.object({ gate: z.string(), blocked: z.boolean(), reasons: z.array(z.string()) }),
  partial: z.boolean(),
  partial_reason: z.string().optional(),
  /** What this run could not do (a missing judge or simulator, errors), in plain words. */
  limitations: z.array(z.string()).default([]),
  episodes: z.array(ReportEpisode),
  forecast: z
    .array(
      z.object({
        rule_class: z.string(),
        level: z.enum(['high', 'medium', 'low']),
        rate: z.number(),
        source: z.string(),
      }),
    )
    .nullable(),
  /** Pro: fixes for broken rules, each verified by rerunning the affected scenarios. Never unverified. */
  suggested_fixes: z
    .array(
      z.object({
        rule_id: z.string(),
        summary: z.string(),
        verified: z.object({ situations: z.number(), fixed: z.number() }),
      }),
    )
    .default([]),
  cost: z.object({
    usd: z.number(),
    model_calls: z.number(),
    cached_calls: z.number(),
    unpriced_calls: z.number(),
    by_purpose: z.record(
      z.string(),
      z.object({ calls: z.number(), cached: z.number(), cost_usd: z.number() }),
    ),
  }),
});
export type Report = z.infer<typeof Report>;
