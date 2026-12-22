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
  pushTrace,
  safeSet,
  sanitize,
  TurnBuilder,
  toIso,
  Warnings,
} from './util.js';

const TOOL_TYPES = new Set(['TOOL', 'SPAN']);

/** Accepts an array of traces, `{ data: [...] }`, or a flat array of observations carrying `traceId`. */
function traceList(json: unknown, warnings: Warnings): Record<string, unknown>[] {
  const items = Array.isArray(json)
    ? json
    : isRecord(json) && Array.isArray(json.data)
      ? json.data
      : isRecord(json) && Array.isArray(json.observations)
        ? [json]
        : undefined;
  if (!items) {
    warnings.add('langfuse: expected an array of traces or { data: [...] }');
    return [];
  }
  const traces: Record<string, unknown>[] = [];
  const fromObservations = new Map<string, Record<string, unknown>>();
  items.forEach((item, i) => {
    if (!isRecord(item)) {
      warnings.add(`langfuse: record ${i} is not an object, skipped`);
      return;
    }
    // A bare observation export: group observations under a synthetic trace.
    if (item.observations === undefined && nonEmpty(item.traceId) && typeof item.type === 'string') {
      const traceId = nonEmpty(item.traceId)!;
      let t = fromObservations.get(traceId);
      if (!t) {
        t = { id: traceId, observations: [] };
        fromObservations.set(traceId, t);
        traces.push(t);
      }
      (t.observations as unknown[]).push(item);
      return;
    }
    traces.push(item);
  });
  return traces;
}

function scoresToOutcome(scores: unknown, into: Record<string, unknown>): void {
  if (!Array.isArray(scores)) return;
  for (const s of scores) {
    if (!isRecord(s)) continue;
    const name = nonEmpty(s.name);
    if (!name) continue;
    const value = s.value ?? s.stringValue;
    if (value !== undefined && value !== null) safeSet(into, name, sanitize(value));
  }
}

function toolTurns(obs: Record<string, unknown>, start?: string, end?: string): TraceTurn[] {
  const name = nonEmpty(obs.name) ?? 'unknown';
  const meta = isRecord(obs.metadata) ? obs.metadata : {};
  const input = isRecord(obs.input) ? obs.input : undefined;
  const id = nonEmpty(meta.tool_call_id) ?? nonEmpty(input?.tool_call_id) ?? nonEmpty(meta.call_id);
  const callId = id ? { call_id: id } : {};
  const turns: TraceTurn[] = [];
  const args = normaliseArgs(obs.input);
  turns.push({
    role: 'tool_call',
    tool: { name, ...callId, ...(args !== undefined ? { args } : {}) },
    ...(start ? { timestamp: start } : {}),
  });
  if (obs.output !== undefined && obs.output !== null) {
    turns.push({
      role: 'tool_result',
      tool: { name, ...callId, result: maybeJson(obs.output) },
      ...(end ? { timestamp: end } : {}),
    });
  }
  return turns;
}

function buildTrace(raw: Record<string, unknown>, index: number, warnings: Warnings) {
  const sourceId = nonEmpty(raw.id);
  const id = `langfuse:${sourceId ?? `#${index}`}`;
  if (!sourceId) warnings.add(`langfuse: record ${index} has no id, using ${id}`);
  const observations = (Array.isArray(raw.observations) ? raw.observations : []).filter(
    (o, i): o is Record<string, unknown> => {
      if (isRecord(o)) return true;
      warnings.add(`${id}: observation ${i} is not an object, skipped`);
      return false;
    },
  );
  const parents = new Set(observations.map((o) => nonEmpty(o.parentObservationId)).filter(Boolean));
  const ordered = observations
    .map((o, order) => ({ o, order, start: toIso(o.startTime) ?? '' }))
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.order - b.order));

  const builder = new TurnBuilder();
  const toolNames = new Map<string, string>();
  let model: string | undefined;
  let provider: string | undefined;
  let generations = 0;

  for (const { o } of ordered) {
    const type = asString(o.type)?.toUpperCase();
    const start = toIso(o.startTime);
    const end = toIso(o.endTime) ?? toIso(o.completionStartTime) ?? start;
    if (type === 'GENERATION') {
      generations++;
      model ??= nonEmpty(o.model);
      const meta = isRecord(o.metadata) ? o.metadata : {};
      provider ??= nonEmpty(meta.provider) ?? nonEmpty(meta.ls_provider);
      builder.addBatch(messagesToTurns(o.input, 'user', toolNames, start));
      builder.addBatch(messagesToTurns(o.output, 'assistant', toolNames, end), { event: 'output' });
    } else if (type && TOOL_TYPES.has(type)) {
      // Plain spans that wrap other observations are structure, not tool calls.
      const obsId = nonEmpty(o.id);
      if (
        type === 'SPAN' &&
        ((obsId && parents.has(obsId)) || (o.input === undefined && o.output === undefined))
      )
        continue;
      if (!nonEmpty(o.name)) continue;
      builder.addBatch(toolTurns(o, start, end), { event: 'tool' });
    }
  }

  if (generations === 0) {
    const ts = toIso(raw.timestamp);
    builder.addBatch(messagesToTurns(raw.input, 'user', toolNames, ts));
    builder.addBatch(messagesToTurns(raw.output, 'assistant', toolNames, ts), { event: 'output' });
  }

  const outcome: Record<string, unknown> = {};
  const traceMeta = isRecord(raw.metadata) ? raw.metadata : undefined;
  if (isRecord(traceMeta?.outcome))
    for (const [k, v] of Object.entries(traceMeta.outcome)) safeSet(outcome, k, sanitize(v));
  scoresToOutcome(raw.scores, outcome);

  const trace: Trace = {
    id,
    source: 'langfuse',
    turns: builder.turns,
    model: { ...(provider ? { provider } : {}), ...(model ? { name: model } : {}) },
    outcome,
    metadata: {
      name: nonEmpty(raw.name),
      session_id: nonEmpty(raw.sessionId),
      user_id: nonEmpty(raw.userId),
      tags: Array.isArray(raw.tags) ? sanitize(raw.tags) : undefined,
      source_metadata: traceMeta ? sanitize(traceMeta) : undefined,
    },
  };
  const started = toIso(raw.timestamp) ?? earliest(ordered.map((x) => x.start || undefined));
  if (started) trace.started_at = started;
  return { trace, dropped: builder.dropped };
}

/** Parses a Langfuse trace export (array of traces with nested observations, or `{ data: [...] }`). */
export function parseLangfuse(json: unknown): ImportResult {
  const warnings = new Warnings();
  const traces: Trace[] = [];
  traceList(json, warnings).forEach((raw, i) => {
    const { trace, dropped } = buildTrace(raw, i, warnings);
    pushTrace(traces, trace, warnings, dropped);
  });
  return { traces, warnings: warnings.result() };
}
