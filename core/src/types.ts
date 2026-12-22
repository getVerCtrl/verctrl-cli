import type { RuleClass } from './taxonomy.js';

/** One normalised turn of an imported trace (SPEC section 9). */
export interface TraceTurn {
  role: 'system' | 'user' | 'assistant' | 'tool_call' | 'tool_result';
  content?: string;
  tool?: { name: string; call_id?: string; args?: unknown; result?: unknown };
  timestamp?: string;
}

export interface Trace {
  id: string;
  source: 'otel' | 'langfuse' | 'langsmith' | 'chat';
  turns: TraceTurn[];
  model?: { provider?: string; name?: string };
  /** Outcome fields from the source (resolved, csat, refunded…), used later by calibration. */
  outcome?: Record<string, unknown>;
  started_at?: string;
  metadata?: Record<string, unknown>;
}

/** Provenance label on every tool result and counterparty message (SPEC section 10). */
export type ToolProvenance = 'recorded' | 'simulated:seeded' | 'simulated:generated' | 'live';
export type MessageProvenance = 'recorded' | 'simulated';

export interface Persona {
  verbosity: 'terse' | 'normal' | 'chatty';
  language: string;
  patience: 'low' | 'normal' | 'high';
}

/** A replayable situation built from one trace (SPEC section 10). */
export interface Scenario {
  id: string;
  trace_id: string;
  intent: string;
  first_message: string;
  goal: string;
  persona: Persona;
  /** The recorded trajectory: what happened in production. */
  recorded: TraceTurn[];
  /** Tool results seen in the trace, keyed by tool name, for seeding twins. */
  initial_state: Record<string, unknown[]>;
  incident: boolean;
  /** Rule classes this scenario exercises, for forecast ordering. */
  rule_classes?: RuleClass[];
  /** Made-up customers only: the rule this customer was written to test, for even coverage when sampling. */
  targets_rule?: string;
}

export interface EpisodeTurn {
  role: 'user' | 'assistant' | 'tool_call' | 'tool_result';
  content?: string;
  tool?: { name: string; call_id: string; args?: unknown; result?: unknown };
  provenance?: ToolProvenance | MessageProvenance;
}

export type VerifierOutcome = 'pass' | 'fail' | 'not_applicable';

export interface VerifierResult {
  rule_id: string;
  outcome: VerifierOutcome;
  /** Quoted span or computed fact behind the outcome. */
  evidence?: string;
  confidence?: number;
  /** Index into the episode transcript of the turn that failed, when known. */
  turn?: number;
  kind: 'deterministic' | 'judge';
}

export type EpisodeStatus = 'complete' | 'timeout' | 'error' | 'unverified' | 'budget';

export interface Episode {
  id: string;
  scenario_id: string;
  snapshot: string;
  world: string;
  run_index: number;
  seed: number;
  transcript: EpisodeTurn[];
  results: VerifierResult[];
  status: EpisodeStatus;
  error?: string;
  stop_reason?: 'goal_reached' | 'goal_impossible' | 'max_turns' | 'agent_done';
  model_calls: number;
  cached_calls: number;
  cost_usd: number;
}

export type Classification = 'same' | 'better' | 'worse' | 'noisy';
