import type { Trace, TraceTurn } from '@verctrl/core';
import {
  asString,
  earliest,
  type ImportResult,
  isRecord,
  maybeJson,
  messagesToTurns,
  nonEmpty,
  normaliseArgs,
  normaliseMessage,
  parseJsonLines,
  pushTrace,
  safeSet,
  sanitize,
  stripBom,
  TurnBuilder,
  toIso,
  tryJson,
  Warnings,
} from './util.js';

interface Run {
  raw: Record<string, unknown>;
  id: string;
  parent?: string;
  traceId?: string;
  type: string;
  start?: string;
  end?: string;
  dotted?: string;
  order: number;
}

function runOf(raw: unknown, order: number, warnings: Warnings): Run | undefined {
  if (!isRecord(raw)) {
    warnings.add(`langsmith: record ${order + 1} is not an object, skipped`);
    return undefined;
  }
  const id = nonEmpty(raw.id);
  if (!id) {
    warnings.add(`langsmith: record ${order + 1} has no id, skipped`);
    return undefined;
  }
  const start = toIso(raw.start_time);
  const end = toIso(raw.end_time);
  const parent = nonEmpty(raw.parent_run_id);
  const traceId = nonEmpty(raw.trace_id);
  const dotted = nonEmpty(raw.dotted_order);
  return {
    raw,
    id,
    type: asString(raw.run_type)?.toLowerCase() ?? '',
    order,
    ...(parent ? { parent } : {}),
    ...(traceId ? { traceId } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(dotted ? { dotted } : {}),
  };
}

function rootOf(run: Run, byId: Map<string, Run>): string {
  let current = run;
  for (let hops = 0; current.parent && hops < 10_000; hops++) {
    const next = byId.get(current.parent);
    if (!next) return current.parent;
    current = next;
  }
  return current.id;
}

function llmOutputTurns(
  outputs: unknown,
  toolNames: Map<string, string>,
  ts: string | undefined,
): TraceTurn[] {
  if (!isRecord(outputs)) return messagesToTurns(outputs, 'assistant', toolNames, ts);
  if (Array.isArray(outputs.generations)) {
    const batch = Array.isArray(outputs.generations[0]) ? outputs.generations[0] : outputs.generations;
    const first = batch[0];
    if (isRecord(first)) {
      if (first.message !== undefined) return messagesToTurns(first.message, 'assistant', toolNames, ts);
      if (typeof first.text === 'string') return messagesToTurns(first.text, 'assistant', toolNames, ts);
    }
    return [];
  }
  return messagesToTurns(outputs, 'assistant', toolNames, ts);
}

function llmInputTurns(inputs: unknown, toolNames: Map<string, string>, ts: string | undefined): TraceTurn[] {
  if (isRecord(inputs) && Array.isArray(inputs.prompts)) {
    const prompt = inputs.prompts[0];
    return typeof prompt === 'string' ? messagesToTurns(prompt, 'user', toolNames, ts) : [];
  }
  return messagesToTurns(inputs, 'user', toolNames, ts);
}

function toolRunTurns(run: Run): TraceTurn[] {
  const raw = run.raw;
  const name = nonEmpty(raw.name) ?? 'unknown';
  const inputs = isRecord(raw.inputs) ? raw.inputs : undefined;
  // `{input: '<json>'}` is the usual wrapper for a tool's arguments.
  let args: unknown = inputs;
  if (inputs && Object.keys(inputs).length === 1 && inputs.input !== undefined)
    args = normaliseArgs(inputs.input);
  else if (inputs) args = sanitize(inputs);
  else args = normaliseArgs(raw.inputs);

  let callId = nonEmpty(inputs?.tool_call_id);
  let result: unknown;
  const outputs = raw.outputs;
  const out = isRecord(outputs) && 'output' in outputs ? outputs.output : outputs;
  const asMessage = normaliseMessage(out);
  if (asMessage?.role === 'tool') {
    callId ??= nonEmpty(asMessage.msg.tool_call_id);
    result = maybeJson(asMessage.msg.content);
  } else if (out !== undefined && out !== null) {
    result = maybeJson(out);
  }
  const meta = isRecord(raw.extra) && isRecord(raw.extra.metadata) ? raw.extra.metadata : {};
  callId ??= nonEmpty(meta.tool_call_id);
  const id = callId ? { call_id: callId } : {};
  const turns: TraceTurn[] = [
    {
      role: 'tool_call',
      tool: { name, ...id, ...(args !== undefined ? { args } : {}) },
      ...(run.start ? { timestamp: run.start } : {}),
    },
  ];
  if (result !== undefined) {
    turns.push({
      role: 'tool_result',
      tool: { name, ...id, result },
      ...(run.end ? { timestamp: run.end } : {}),
    });
  } else if (nonEmpty(raw.error)) {
    turns.push({
      role: 'tool_result',
      tool: { name, ...id, result: { error: nonEmpty(raw.error) } },
      ...(run.end ? { timestamp: run.end } : {}),
    });
  }
  return turns;
}

function feedbackToOutcome(stats: unknown, into: Record<string, unknown>): void {
  if (!isRecord(stats)) return;
  for (const [key, value] of Object.entries(stats)) {
    if (isRecord(value) && typeof value.avg === 'number') safeSet(into, key, value.avg);
    else safeSet(into, key, sanitize(value));
  }
}

function buildTrace(traceId: string, runs: Run[], byId: Map<string, Run>) {
  const allDotted = runs.every((r) => r.dotted);
  runs.sort((a, b) => {
    const ka = allDotted ? a.dotted! : (a.start ?? '');
    const kb = allDotted ? b.dotted! : (b.start ?? '');
    return ka < kb ? -1 : ka > kb ? 1 : a.order - b.order;
  });
  const builder = new TurnBuilder();
  const toolNames = new Map<string, string>();
  const outcome: Record<string, unknown> = {};
  let model: string | undefined;
  let provider: string | undefined;
  let llmRuns = 0;

  for (const run of runs) {
    const raw = run.raw;
    feedbackToOutcome(raw.feedback_stats, outcome);
    const extra = isRecord(raw.extra) ? raw.extra : {};
    const meta = isRecord(extra.metadata) ? extra.metadata : {};
    const params = isRecord(extra.invocation_params) ? extra.invocation_params : {};
    if (run.type === 'llm') {
      llmRuns++;
      model ??= nonEmpty(params.model) ?? nonEmpty(params.model_name) ?? nonEmpty(meta.ls_model_name);
      provider ??= nonEmpty(meta.ls_provider) ?? nonEmpty(params._type);
      builder.addBatch(llmInputTurns(raw.inputs, toolNames, run.start));
      builder.addBatch(llmOutputTurns(raw.outputs, toolNames, run.end ?? run.start), { event: 'output' });
    } else if (run.type === 'tool') {
      builder.addBatch(toolRunTurns(run), { event: 'tool' });
    }
  }

  const root = runs.find((r) => !r.parent || !byId.has(r.parent)) ?? runs[0];
  if (llmRuns === 0 && root) {
    builder.addBatch(messagesToTurns(root.raw.inputs, 'user', toolNames, root.start));
    builder.addBatch(messagesToTurns(root.raw.outputs, 'assistant', toolNames, root.end), {
      event: 'output',
    });
  }

  const trace: Trace = {
    id: `langsmith:${traceId}`,
    source: 'langsmith',
    turns: builder.turns,
    model: { ...(provider ? { provider } : {}), ...(model ? { name: model } : {}) },
    outcome,
    metadata: {
      name: root ? nonEmpty(root.raw.name) : undefined,
      run_count: runs.length,
      session_id: root ? nonEmpty(root.raw.session_id) : undefined,
    },
  };
  const started = earliest(runs.map((r) => r.start));
  if (started) trace.started_at = started;
  return { trace, dropped: builder.dropped };
}

/** Parses a LangSmith run export: JSON Lines of runs (a JSON array of runs is also accepted). */
export function parseLangsmith(text: string): ImportResult {
  const warnings = new Warnings();
  const traces: Trace[] = [];
  const body = stripBom(text).trim();
  let records: unknown[];
  if (body.startsWith('[')) {
    const parsed = tryJson(body);
    records =
      parsed.ok && Array.isArray(parsed.value) ? parsed.value : parseJsonLines(body, warnings, 'langsmith');
  } else {
    records = parseJsonLines(body, warnings, 'langsmith');
  }
  const runs = records.map((r, i) => runOf(r, i, warnings)).filter((r): r is Run => r !== undefined);
  const byId = new Map(runs.map((r) => [r.id, r]));
  const groups = new Map<string, Run[]>();
  for (const run of runs) {
    const key = run.traceId ?? rootOf(run, byId);
    const list = groups.get(key);
    if (list) list.push(run);
    else groups.set(key, [run]);
  }
  for (const [traceId, group] of groups) {
    const { trace, dropped } = buildTrace(traceId, group, byId);
    pushTrace(traces, trace, warnings, dropped);
  }
  return { traces, warnings: warnings.result() };
}
