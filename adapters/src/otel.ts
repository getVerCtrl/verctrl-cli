import type { Trace, TraceTurn } from '@verctrl/core';
import {
  asString,
  contentToText,
  type ImportResult,
  isRecord,
  mapRole,
  maybeJson,
  messageToTurns,
  nanosToIso,
  nonEmpty,
  normaliseArgs,
  pushTrace,
  safeSet,
  sanitize,
  TurnBuilder,
  Warnings,
} from './util.js';

type Attrs = Record<string, unknown>;

interface FlatSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  start: bigint;
  end: bigint;
  startIso?: string;
  endIso?: string;
  attrs: Attrs;
  resource: Attrs;
  events: { name: string; time?: string; attrs: Attrs }[];
  order: number;
}

const OUTCOME_PREFIXES = ['verctrl.outcome.', 'app.outcome.'];

/** Converts one OTLP AnyValue to a plain JS value. */
function anyValue(v: unknown, depth = 0): unknown {
  if (!isRecord(v) || depth > 16) return undefined;
  if ('stringValue' in v) return asString(v.stringValue);
  if ('intValue' in v) {
    const n = Number(v.intValue);
    return Number.isSafeInteger(n) ? n : asString(v.intValue);
  }
  if ('doubleValue' in v) return typeof v.doubleValue === 'number' ? v.doubleValue : Number(v.doubleValue);
  if ('boolValue' in v) return v.boolValue === true || v.boolValue === 'true';
  if ('arrayValue' in v) {
    const values = isRecord(v.arrayValue) && Array.isArray(v.arrayValue.values) ? v.arrayValue.values : [];
    return values.map((x) => anyValue(x, depth + 1));
  }
  if ('kvlistValue' in v) {
    const values = isRecord(v.kvlistValue) && Array.isArray(v.kvlistValue.values) ? v.kvlistValue.values : [];
    return attributes(values, depth + 1);
  }
  if ('bytesValue' in v) return asString(v.bytesValue);
  return undefined;
}

function attributes(list: unknown, depth = 0): Attrs {
  const out: Attrs = {};
  if (!Array.isArray(list)) return out;
  for (const kv of list) {
    if (!isRecord(kv)) continue;
    const key = asString(kv.key);
    if (key === undefined) continue;
    safeSet(out, key, anyValue(kv.value, depth));
  }
  return out;
}

function laterOf(a: bigint, b: bigint): bigint {
  return b > a ? b : a;
}

function nanos(v: unknown): bigint {
  const s = asString(v);
  return s !== undefined && /^\d+$/.test(s) ? BigInt(s) : 0n;
}

/** Accepts one ExportTraceServiceRequest, an array of them, or an array of resourceSpans. */
function resourceSpansOf(json: unknown): unknown[] {
  if (Array.isArray(json))
    return json.flatMap((x) => (isRecord(x) && 'resourceSpans' in x ? resourceSpansOf(x) : [x]));
  if (isRecord(json) && Array.isArray(json.resourceSpans)) return json.resourceSpans;
  return [];
}

function flatten(json: unknown, warnings: Warnings): FlatSpan[] {
  const spans: FlatSpan[] = [];
  const rss = resourceSpansOf(json);
  if (rss.length === 0) warnings.add('otel: no resourceSpans found');
  let order = 0;
  for (const rs of rss) {
    if (!isRecord(rs)) {
      warnings.add('otel: resourceSpans entry is not an object, skipped');
      continue;
    }
    const resource = attributes(isRecord(rs.resource) ? rs.resource.attributes : undefined);
    const scopes = Array.isArray(rs.scopeSpans)
      ? rs.scopeSpans
      : Array.isArray(rs.instrumentationLibrarySpans)
        ? rs.instrumentationLibrarySpans
        : [];
    for (const ss of scopes) {
      if (!isRecord(ss) || !Array.isArray(ss.spans)) continue;
      for (const span of ss.spans) {
        if (!isRecord(span)) {
          warnings.add('otel: span is not an object, skipped');
          continue;
        }
        const traceId = nonEmpty(span.traceId);
        if (!traceId) {
          warnings.add(`otel: span ${asString(span.spanId) ?? '?'} has no traceId, skipped`);
          continue;
        }
        const events = Array.isArray(span.events)
          ? span.events.filter(isRecord).map((e) => {
              const time = nanosToIso(e.timeUnixNano);
              return {
                name: asString(e.name) ?? '',
                attrs: attributes(e.attributes),
                ...(time ? { time } : {}),
              };
            })
          : [];
        const startIso = nanosToIso(span.startTimeUnixNano);
        const endIso = nanosToIso(span.endTimeUnixNano);
        spans.push({
          traceId,
          spanId: asString(span.spanId) ?? '',
          parentSpanId: asString(span.parentSpanId) ?? '',
          name: asString(span.name) ?? '',
          start: nanos(span.startTimeUnixNano),
          end: nanos(span.endTimeUnixNano),
          attrs: attributes(span.attributes),
          resource,
          events,
          order: order++,
          ...(startIso ? { startIso } : {}),
          ...(endIso ? { endIso } : {}),
        });
      }
    }
  }
  return spans;
}

function parseJsonAttr(value: unknown): unknown {
  return typeof value === 'string' ? maybeJson(value) : sanitize(value);
}

/** Converts semconv message parts (`gen_ai.input.messages` / `gen_ai.output.messages`) to turns. */
function partsMessagesToTurns(
  raw: unknown,
  toolNames: Map<string, string>,
  ts: string | undefined,
): TraceTurn[] {
  const value = parseJsonAttr(raw);
  if (!Array.isArray(value)) return [];
  const turns: TraceTurn[] = [];
  const stamp = ts ? { timestamp: ts } : {};
  for (const msg of value) {
    if (!isRecord(msg)) continue;
    const role = mapRole(msg.role);
    if (!role) continue;
    if (!Array.isArray(msg.parts)) {
      // Some instrumentations emit plain `{role, content}` here.
      turns.push(...messageToTurns(msg, role, toolNames, ts));
      continue;
    }
    const texts: string[] = [];
    const extra: TraceTurn[] = [];
    for (const part of msg.parts) {
      if (!isRecord(part)) continue;
      if (part.type === 'text') {
        const t = asString(part.content) ?? asString(part.text);
        if (t !== undefined) texts.push(t);
      } else if (part.type === 'tool_call') {
        const name = nonEmpty(part.name) ?? 'unknown';
        const id = nonEmpty(part.id);
        if (id) toolNames.set(id, name);
        extra.push({
          role: 'tool_call',
          tool: { name, ...(id ? { call_id: id } : {}), args: normaliseArgs(part.arguments) },
          ...stamp,
        });
      } else if (part.type === 'tool_call_response') {
        const id = nonEmpty(part.id);
        extra.push({
          role: 'tool_result',
          tool: {
            name: (id ? toolNames.get(id) : undefined) ?? nonEmpty(part.name) ?? 'unknown',
            ...(id ? { call_id: id } : {}),
            result: maybeJson(part.response ?? part.result),
          },
          ...stamp,
        });
      }
    }
    const text = texts.join('\n');
    if (text.trim() !== '' && role !== 'tool') turns.push({ role, content: text, ...stamp });
    turns.push(...extra);
  }
  return turns;
}

/** Converts `gen_ai.system_instructions` (parts array or string) to a system turn. */
function systemInstructions(raw: unknown, ts: string | undefined): TraceTurn[] {
  const value = parseJsonAttr(raw);
  const text = typeof value === 'string' ? value : contentToText(value);
  return text && text.trim() !== ''
    ? [{ role: 'system', content: text, ...(ts ? { timestamp: ts } : {}) }]
    : [];
}

/** Converts the older per-message span events to turns. */
function eventTurns(
  span: FlatSpan,
  toolNames: Map<string, string>,
): { input: TraceTurn[]; output: TraceTurn[] } {
  const input: TraceTurn[] = [];
  const output: TraceTurn[] = [];
  for (const ev of span.events) {
    const ts = ev.time ?? span.startIso;
    const a = ev.attrs;
    const msg: Record<string, unknown> = {
      content: a.content,
      tool_calls: parseJsonAttr(a.tool_calls),
      tool_call_id: a.id,
    };
    switch (ev.name) {
      case 'gen_ai.system.message':
        input.push(...messageToTurns(msg, 'system', toolNames, ts));
        break;
      case 'gen_ai.user.message':
        input.push(...messageToTurns(msg, 'user', toolNames, ts));
        break;
      case 'gen_ai.assistant.message':
        input.push(...messageToTurns(msg, 'assistant', toolNames, ts));
        break;
      case 'gen_ai.tool.message':
        input.push(...messageToTurns(msg, 'tool', toolNames, ts));
        break;
      case 'gen_ai.choice': {
        const inner = parseJsonAttr(a.message);
        const choice = isRecord(inner) ? inner : msg;
        output.push(...messageToTurns(choice, 'assistant', toolNames, ev.time ?? span.endIso));
        break;
      }
    }
  }
  return { input, output };
}

/** Older indexed attributes: `gen_ai.prompt.N.role/content`, `gen_ai.completion.N.role/content`. */
function indexedTurns(
  attrs: Attrs,
  prefix: string,
  toolNames: Map<string, string>,
  ts: string | undefined,
): TraceTurn[] {
  const byIndex = new Map<number, Record<string, unknown>>();
  for (const [key, value] of Object.entries(attrs)) {
    if (!key.startsWith(prefix)) continue;
    const m = /^(\d+)\.(.+)$/.exec(key.slice(prefix.length));
    if (!m) continue;
    const i = Number(m[1]);
    if (i > 10_000) continue;
    const entry = byIndex.get(i) ?? {};
    safeSet(entry, m[2]!, value);
    byIndex.set(i, entry);
  }
  const turns: TraceTurn[] = [];
  for (const i of [...byIndex.keys()].sort((x, y) => x - y)) {
    const entry = byIndex.get(i)!;
    const role = mapRole(entry.role) ?? (prefix.includes('completion') ? 'assistant' : undefined);
    if (!role) continue;
    turns.push(
      ...messageToTurns({ ...entry, tool_calls: parseJsonAttr(entry.tool_calls) }, role, toolNames, ts),
    );
  }
  return turns;
}

function isToolSpan(span: FlatSpan): boolean {
  return span.attrs['gen_ai.operation.name'] === 'execute_tool';
}

function isLlmSpan(span: FlatSpan): boolean {
  const op = span.attrs['gen_ai.operation.name'];
  if (op === 'chat' || op === 'text_completion' || op === 'generate_content') return true;
  return (
    span.attrs['gen_ai.request.model'] !== undefined ||
    span.attrs['gen_ai.input.messages'] !== undefined ||
    span.events.some((e) => e.name.startsWith('gen_ai.'))
  );
}

function collectOutcome(attrs: Attrs, into: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(attrs)) {
    const prefix = OUTCOME_PREFIXES.find((p) => key.startsWith(p));
    if (prefix && key.length > prefix.length) safeSet(into, key.slice(prefix.length), sanitize(value));
  }
}

function buildTrace(
  traceId: string,
  spans: FlatSpan[],
  warnings: Warnings,
): { trace: Trace; dropped: number } {
  spans.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.order - b.order));
  const builder = new TurnBuilder();
  const toolNames = new Map<string, string>();
  const outcome: Record<string, unknown> = {};
  let provider: string | undefined;
  let model: string | undefined;
  let conversationId: string | undefined;
  let serviceName: string | undefined;

  // Spans that wrap other GenAI spans (agent invocations) repeat their children's messages: skip them.
  const bySpanId = new Map(spans.map((s) => [s.spanId, s]));
  const wrappers = new Set<string>();
  for (const span of spans) {
    if (!isToolSpan(span) && !isLlmSpan(span)) continue;
    let parent = bySpanId.get(span.parentSpanId);
    for (let hops = 0; parent && hops < 1000; hops++) {
      if (wrappers.has(parent.spanId)) break;
      wrappers.add(parent.spanId);
      parent = bySpanId.get(parent.parentSpanId);
    }
  }

  // Inputs are recorded at span start, outputs at span end, so turns follow wall-clock order.
  const pendingOutputs = new Map<FlatSpan, TraceTurn[]>();
  const actions: { at: bigint; order: number; run: () => void }[] = [];
  for (const span of spans) {
    const a = span.attrs;
    collectOutcome(span.resource, outcome);
    collectOutcome(a, outcome);
    serviceName ??= asString(span.resource['service.name']);
    conversationId ??= asString(a['gen_ai.conversation.id']);
    provider ??= nonEmpty(a['gen_ai.provider.name']) ?? nonEmpty(a['gen_ai.system']);
    if (span.spanId && wrappers.has(span.spanId)) continue;

    if (isToolSpan(span)) {
      const name = nonEmpty(a['gen_ai.tool.name']) ?? 'unknown';
      const id = nonEmpty(a['gen_ai.tool.call.id']);
      const callId = id ? { call_id: id } : {};
      const args = normaliseArgs(a['gen_ai.tool.call.arguments']);
      const batch: TraceTurn[] = [
        {
          role: 'tool_call',
          tool: { name, ...callId, ...(args !== undefined ? { args } : {}) },
          ...(span.startIso ? { timestamp: span.startIso } : {}),
        },
      ];
      if (a['gen_ai.tool.call.result'] !== undefined) {
        batch.push({
          role: 'tool_result',
          tool: { name, ...callId, result: maybeJson(a['gen_ai.tool.call.result']) },
          ...(span.endIso ? { timestamp: span.endIso } : {}),
        });
      }
      actions.push({
        at: span.start,
        order: span.order * 2,
        run: () => {
          if (id) toolNames.set(id, name);
          builder.addBatch(batch, { event: 'tool' });
        },
      });
      continue;
    }

    if (!isLlmSpan(span)) continue;
    model ??= nonEmpty(a['gen_ai.response.model']) ?? nonEmpty(a['gen_ai.request.model']);
    actions.push({
      at: span.start,
      order: span.order * 2,
      run: () => {
        const fromEvents = eventTurns(span, toolNames);
        const input = [
          ...systemInstructions(a['gen_ai.system_instructions'], span.startIso),
          ...partsMessagesToTurns(a['gen_ai.input.messages'], toolNames, span.startIso),
          ...fromEvents.input,
          ...indexedTurns(a, 'gen_ai.prompt.', toolNames, span.startIso),
        ];
        const output = [
          ...partsMessagesToTurns(a['gen_ai.output.messages'], toolNames, span.endIso),
          ...fromEvents.output,
          ...indexedTurns(a, 'gen_ai.completion.', toolNames, span.endIso),
        ];
        if (input.length === 0 && output.length === 0) {
          warnings.add(`otel:${traceId}: LLM span ${span.spanId || span.name} carries no messages`);
        }
        builder.addBatch(input);
        pendingOutputs.set(span, output);
      },
    });
    actions.push({
      at: laterOf(span.start, span.end),
      order: span.order * 2 + 1,
      run: () => builder.addBatch(pendingOutputs.get(span) ?? [], { event: 'output' }),
    });
  }
  actions.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : x.order - y.order));
  for (const action of actions) action.run();

  const trace: Trace = {
    id: `otel:${traceId}`,
    source: 'otel',
    turns: builder.turns,
    model: { ...(provider ? { provider } : {}), ...(model ? { name: model } : {}) },
    outcome,
    metadata: {
      service_name: serviceName,
      conversation_id: conversationId,
      span_count: spans.length,
    },
  };
  const startIso = spans.find((s) => s.startIso)?.startIso;
  if (startIso) trace.started_at = startIso;
  return { trace, dropped: builder.dropped };
}

/**
 * Parses OTLP/JSON (`{ resourceSpans: [...] }`, or an array of such requests) carrying OpenTelemetry
 * GenAI semantic-convention spans. Spans are grouped by traceId and ordered by start time.
 */
export function parseOtel(json: unknown): ImportResult {
  const warnings = new Warnings();
  const traces: Trace[] = [];
  const groups = new Map<string, FlatSpan[]>();
  for (const span of flatten(json, warnings)) {
    const list = groups.get(span.traceId);
    if (list) list.push(span);
    else groups.set(span.traceId, [span]);
  }
  for (const [traceId, spans] of groups) {
    const { trace, dropped } = buildTrace(traceId, spans, warnings);
    pushTrace(traces, trace, warnings, dropped);
  }
  return { traces, warnings: warnings.result() };
}
