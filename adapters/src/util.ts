import type { Trace, TraceTurn } from '@verctrl/core';

/** Result of every importer: the traces that parsed, plus a warning per skipped or repaired record. */
export interface ImportResult {
  traces: Trace[];
  warnings: string[];
}

export type TraceFormat = Trace['source'];

/** Largest input text accepted by `importTraces` (characters). */
export const MAX_INPUT_CHARS = 128 * 1024 * 1024;
/** Longest content string kept on a turn; longer strings are truncated with a warning. */
export const MAX_CONTENT_CHARS = 100_000;
/** Most turns kept per trace; the rest are dropped with a warning. */
export const MAX_TURNS_PER_TRACE = 5_000;
/** Most traces produced by one import. */
export const MAX_TRACES = 100_000;
/** Most warning lines kept; the remainder is summarised in one final line. */
export const MAX_WARNINGS = 500;
/** Deepest nesting kept for tool args / results / outcome values. */
const MAX_DEPTH = 32;

const TRUNCATION_MARK = '…[truncated]';

/** Collects warnings with a hard cap so a hostile file cannot produce unbounded output. */
export class Warnings {
  readonly list: string[] = [];
  private dropped = 0;

  add(message: string): void {
    if (this.list.length < MAX_WARNINGS)
      this.list.push(message.length > 500 ? `${message.slice(0, 500)}…` : message);
    else this.dropped++;
  }

  result(): string[] {
    return this.dropped > 0 ? [...this.list, `${this.dropped} more warnings suppressed`] : [...this.list];
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return undefined;
}

export function nonEmpty(value: unknown): string | undefined {
  const s = asString(value);
  return s !== undefined && s.trim() !== '' ? s : undefined;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Assigns `obj[key] = value`, ignoring keys that could alter an object's prototype. */
export function safeSet(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (UNSAFE_KEYS.has(key)) return;
  obj[key] = value;
}

/**
 * Copies a JSON-like value, dropping prototype-altering keys, functions and anything nested deeper
 * than MAX_DEPTH, and truncating very long strings.
 */
export function sanitize(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return clip(value);
  if (typeof value === 'bigint') return value.toString();
  if (depth >= MAX_DEPTH) return '[too deep]';
  if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) safeSet(out, k, sanitize(v, depth + 1));
    return out;
  }
  return undefined;
}

export function clip(text: string, warnings?: Warnings, where?: string): string {
  if (text.length <= MAX_CONTENT_CHARS) return text;
  warnings?.add(`${where ?? 'content'}: truncated ${text.length} characters to ${MAX_CONTENT_CHARS}`);
  return text.slice(0, MAX_CONTENT_CHARS) + TRUNCATION_MARK;
}

/** Parses JSON without throwing; returns undefined when the text is not JSON. */
export function tryJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** Parses a string as JSON when it looks like a JSON object or array, else returns the string. */
export function maybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return sanitize(value);
  const t = value.trim();
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    const parsed = tryJson(t);
    if (parsed.ok) return sanitize(parsed.value);
  }
  return clip(value);
}

/** Strips a UTF-8 byte order mark. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Splits JSON Lines text into parsed values, warning about lines that are not JSON. */
export function parseJsonLines(text: string, warnings: Warnings, label: string): unknown[] {
  const out: unknown[] = [];
  const lines = stripBom(text).split(/\r?\n/);
  lines.forEach((line, i) => {
    if (line.trim() === '') return;
    const parsed = tryJson(line);
    if (parsed.ok) out.push(parsed.value);
    else warnings.add(`${label} line ${i + 1}: not valid JSON, skipped`);
  });
  return out;
}

const ISO_NO_ZONE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/**
 * Normalises a timestamp to ISO 8601 UTC. Accepts ISO strings (zone-less strings are read as UTC),
 * epoch seconds, milliseconds, microseconds or nanoseconds. Returns undefined when unparseable.
 */
export function toIso(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number' || typeof value === 'bigint' || /^\s*\d+(\.\d+)?\s*$/.test(String(value))) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    let ms: number;
    if (n < 1e11) ms = n * 1000;
    else if (n < 1e14) ms = n;
    else if (n < 1e17) ms = n / 1000;
    else ms = n / 1e6;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  if (typeof value !== 'string') return undefined;
  let s = value.trim();
  if (ISO_NO_ZONE.test(s)) s = `${s.replace(' ', 'T')}Z`;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** OTLP nanosecond timestamp (string or number) to ISO, keeping nanosecond ordering available. */
export function nanosToIso(value: unknown): string | undefined {
  const s = asString(value);
  if (s === undefined || !/^\d+$/.test(s) || s === '0') return undefined;
  const ms = Number(BigInt(s) / 1_000_000n);
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * Flattens message content into a string. Strings pass through; arrays of content parts
 * (OpenAI `{type:'text', text}`, Anthropic text blocks, OTel `{type:'text', content}`) are joined
 * with newlines; other objects are JSON encoded.
 */
export function contentToText(content: unknown): string | undefined {
  if (content === undefined || content === null) return undefined;
  if (typeof content === 'string') return clip(content);
  if (typeof content === 'number' || typeof content === 'boolean') return String(content);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (isRecord(part)) {
        const t = asString(part.text) ?? asString(part.content);
        if (
          t !== undefined &&
          (part.type === undefined || part.type === 'text' || part.type === 'output_text')
        )
          parts.push(t);
      }
    }
    return parts.length > 0 ? clip(parts.join('\n')) : undefined;
  }
  if (isRecord(content)) {
    const t = asString(content.text) ?? asString(content.content);
    if (t !== undefined) return clip(t);
    try {
      return clip(JSON.stringify(sanitize(content)));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Normalises tool arguments: JSON strings become objects, objects are sanitised. */
export function normaliseArgs(args: unknown): unknown {
  if (args === undefined || args === null || args === '') return undefined;
  return maybeJson(args);
}

/** Maps free-form role names to TraceTurn roles. Returns undefined for unknown roles. */
export function mapRole(role: unknown): 'system' | 'user' | 'assistant' | 'tool' | undefined {
  const r = asString(role)?.trim().toLowerCase();
  switch (r) {
    case 'user':
    case 'human':
    case 'customer':
    case 'humanmessage':
      return 'user';
    case 'assistant':
    case 'ai':
    case 'agent':
    case 'bot':
    case 'model':
    case 'aimessage':
      return 'assistant';
    case 'system':
    case 'developer':
    case 'systemmessage':
      return 'system';
    case 'tool':
    case 'function':
    case 'ipython':
    case 'toolmessage':
    case 'functionmessage':
      return 'tool';
    default:
      return undefined;
  }
}

/**
 * Converts one chat message in a common provider shape into turns. Handles OpenAI messages
 * (`tool_calls`, `role:'tool'` with `tool_call_id`), Anthropic content blocks (`tool_use`,
 * `tool_result`) and LangChain message dicts (`tool_calls: [{name, args, id}]`).
 * `toolNames` maps call ids to tool names so tool results can be named.
 */
export function messageToTurns(
  msg: Record<string, unknown>,
  role: 'system' | 'user' | 'assistant' | 'tool',
  toolNames: Map<string, string>,
  timestamp?: string,
): TraceTurn[] {
  const turns: TraceTurn[] = [];
  const ts = timestamp ? { timestamp } : {};
  const content = msg.content;

  if (role === 'tool') {
    const callId = nonEmpty(msg.tool_call_id) ?? nonEmpty(msg.id);
    const name = nonEmpty(msg.name) ?? (callId ? toolNames.get(callId) : undefined) ?? 'unknown';
    turns.push({
      role: 'tool_result',
      tool: { name, ...(callId ? { call_id: callId } : {}), result: toolResultValue(content) },
      ...ts,
    });
    return turns;
  }

  // Anthropic-style content blocks carry tool use and results inline.
  const blocks = Array.isArray(content) ? content.filter(isRecord) : [];
  const text = contentToText(content);
  if (text !== undefined && text.trim() !== '') turns.push({ role, content: text, ...ts });

  for (const b of blocks) {
    if (b.type === 'tool_use') {
      const id = nonEmpty(b.id);
      const name = nonEmpty(b.name) ?? 'unknown';
      if (id) toolNames.set(id, name);
      turns.push({
        role: 'tool_call',
        tool: { name, ...(id ? { call_id: id } : {}), args: normaliseArgs(b.input) },
        ...ts,
      });
    } else if (b.type === 'tool_result') {
      const id = nonEmpty(b.tool_use_id);
      const name = (id ? toolNames.get(id) : undefined) ?? 'unknown';
      turns.push({
        role: 'tool_result',
        tool: { name, ...(id ? { call_id: id } : {}), result: toolResultValue(b.content) },
        ...ts,
      });
    }
  }

  const additional = isRecord(msg.additional_kwargs) ? msg.additional_kwargs : undefined;
  const calls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls
    : Array.isArray(additional?.tool_calls)
      ? additional.tool_calls
      : [];
  for (const call of calls) {
    if (!isRecord(call)) continue;
    const fn = isRecord(call.function) ? call.function : undefined;
    const name = nonEmpty(fn?.name) ?? nonEmpty(call.name) ?? 'unknown';
    const id = nonEmpty(call.id);
    if (id) toolNames.set(id, name);
    const args = fn ? fn.arguments : (call.args ?? call.arguments ?? call.input);
    turns.push({
      role: 'tool_call',
      tool: { name, ...(id ? { call_id: id } : {}), args: normaliseArgs(args) },
      ...ts,
    });
  }
  const fnCall = isRecord(msg.function_call) ? msg.function_call : undefined;
  if (fnCall) {
    turns.push({
      role: 'tool_call',
      tool: { name: nonEmpty(fnCall.name) ?? 'unknown', args: normaliseArgs(fnCall.arguments) },
      ...ts,
    });
  }
  return turns;
}

function toolResultValue(content: unknown): unknown {
  if (Array.isArray(content)) {
    const text = contentToText(content);
    return text !== undefined ? maybeJson(text) : sanitize(content);
  }
  return maybeJson(content);
}

function canonical(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') {
    const parsed = maybeJson(value);
    if (typeof parsed !== 'string') return canonical(parsed);
    return JSON.stringify(value.trim());
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? '';
}

/** Identity of a turn for de-duplication across re-sent conversation history. */
function turnKey(turn: TraceTurn): string {
  if (turn.role === 'tool_call' || turn.role === 'tool_result') {
    const t = turn.tool;
    if (t?.call_id) return `${turn.role}#${t.call_id}`;
    const body = turn.role === 'tool_call' ? t?.args : t?.result;
    return `${turn.role}|${t?.name ?? ''}|${canonical(body)}`;
  }
  return `${turn.role}|${(turn.content ?? '').trim()}`;
}

/**
 * Builds an ordered turn list from batches of messages. LLM calls re-send the conversation so far on
 * every request, so each batch is aligned against what was already seen: the n-th occurrence of a
 * message inside a batch is new only if the list holds fewer than n copies of it. Duplicates enrich
 * the turn already recorded (timestamp, tool args or result) instead of being appended again.
 */
export class TurnBuilder {
  readonly turns: TraceTurn[] = [];
  private readonly byKey = new Map<string, TraceTurn[]>();
  private readonly claims = new Map<string, WeakSet<TraceTurn>>();
  private overflow = 0;

  /**
   * Adds a batch of turns. A history batch (default) is a re-sent conversation, aligned by occurrence
   * count. An event batch (`event: '<kind>'`, e.g. 'output' for a model response or 'tool' for a tool
   * execution) records something that happened once: each of its turns merges with at most one
   * recorded turn not already claimed by an earlier event of the same kind, so two identical tool
   * calls stay two turns while a tool execution still merges with the model output that requested it.
   */
  addBatch(batch: TraceTurn[], opts: { event?: 'output' | 'tool' } = {}): void {
    const claimed = opts.event ? this.claimsFor(opts.event) : undefined;
    const seen = new Map<string, number>();
    for (const turn of batch) {
      const key = turnKey(turn);
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      const existing = this.byKey.get(key);
      // A call id names one call, so turns carrying it always merge; others honour event claims.
      const prior =
        turn.tool?.call_id !== undefined
          ? existing?.[0]
          : opts.event
            ? existing?.find((x) => !claimed?.has(x))
            : existing?.[n - 1];
      if (prior) {
        merge(prior, turn);
        claimed?.add(prior);
        continue;
      }
      // A tool turn recorded without call id may match one now carrying an id (or vice versa).
      if ((turn.role === 'tool_call' || turn.role === 'tool_result') && turn.tool) {
        const loose = this.findLooseToolMatch(turn, claimed);
        if (loose) {
          merge(loose, turn);
          claimed?.add(loose);
          continue;
        }
      }
      const added = this.push(key, turn);
      if (added) claimed?.add(added);
    }
  }

  private claimsFor(kind: string): WeakSet<TraceTurn> {
    let set = this.claims.get(kind);
    if (!set) {
      set = new WeakSet();
      this.claims.set(kind, set);
    }
    return set;
  }

  private findLooseToolMatch(
    turn: TraceTurn,
    claimed: WeakSet<TraceTurn> | undefined,
  ): TraceTurn | undefined {
    const t = turn.tool!;
    const body = (x: TraceTurn) => (x.role === 'tool_call' ? x.tool?.args : x.tool?.result);
    for (let i = this.turns.length - 1; i >= 0 && i >= this.turns.length - 50; i--) {
      const prev = this.turns[i]!;
      const p = prev.tool;
      if (prev.role !== turn.role || !p || claimed?.has(prev)) continue;
      if (Boolean(p.call_id) === Boolean(t.call_id)) continue;
      if (p.name !== 'unknown' && t.name !== 'unknown' && p.name !== t.name) continue;
      const a = body(prev);
      const b = body(turn);
      if (a !== undefined && b !== undefined && canonical(a) !== canonical(b)) continue;
      if (!p.call_id && t.call_id) {
        // Re-key so later batches carrying the id find this turn directly.
        const oldKey = turnKey(prev);
        const list = this.byKey.get(oldKey);
        if (list)
          this.byKey.set(
            oldKey,
            list.filter((x) => x !== prev),
          );
        p.call_id = t.call_id;
        this.byKey.set(turnKey(prev), [prev]);
      }
      return prev;
    }
    return undefined;
  }

  private push(key: string, turn: TraceTurn): TraceTurn | undefined {
    if (this.turns.length >= MAX_TURNS_PER_TRACE) {
      this.overflow++;
      return undefined;
    }
    const copy: TraceTurn = { ...turn, ...(turn.tool ? { tool: { ...turn.tool } } : {}) };
    this.turns.push(copy);
    const list = this.byKey.get(key);
    if (list) list.push(copy);
    else this.byKey.set(key, [copy]);
    return copy;
  }

  /** Number of turns dropped because the trace exceeded MAX_TURNS_PER_TRACE. */
  get dropped(): number {
    return this.overflow;
  }
}

function merge(into: TraceTurn, from: TraceTurn): void {
  if (!into.timestamp && from.timestamp) into.timestamp = from.timestamp;
  if (into.tool && from.tool) {
    if (into.tool.name === 'unknown' && from.tool.name !== 'unknown') into.tool.name = from.tool.name;
    if (!into.tool.call_id && from.tool.call_id) into.tool.call_id = from.tool.call_id;
    if (into.tool.args === undefined && from.tool.args !== undefined) into.tool.args = from.tool.args;
    if (into.tool.result === undefined && from.tool.result !== undefined) into.tool.result = from.tool.result;
  }
}

/** Adds a finished trace unless it has no user or assistant turn, or the trace cap is reached. */
export function pushTrace(traces: Trace[], trace: Trace, warnings: Warnings, dropped = 0): void {
  if (dropped > 0) warnings.add(`${trace.id}: ${dropped} turns beyond ${MAX_TURNS_PER_TRACE} dropped`);
  if (!trace.turns.some((t) => t.role === 'user' || t.role === 'assistant')) {
    warnings.add(`${trace.id}: no user or assistant turns, skipped`);
    return;
  }
  if (traces.length >= MAX_TRACES) {
    warnings.add(`${trace.id}: more than ${MAX_TRACES} traces in one import, skipped`);
    return;
  }
  let truncated = 0;
  for (const turn of trace.turns) {
    if (turn.content === undefined) continue;
    const already =
      turn.content.length === MAX_CONTENT_CHARS + TRUNCATION_MARK.length &&
      turn.content.endsWith(TRUNCATION_MARK);
    if (already || turn.content.length > MAX_CONTENT_CHARS) truncated++;
    if (!already) turn.content = clip(turn.content);
  }
  if (truncated > 0)
    warnings.add(`${trace.id}: ${truncated} turns truncated to ${MAX_CONTENT_CHARS} characters`);
  traces.push(stripUndefined(trace));
}

function stripUndefined(trace: Trace): Trace {
  const out: Trace = { id: trace.id, source: trace.source, turns: trace.turns };
  if (trace.model && (trace.model.name || trace.model.provider)) {
    out.model = {};
    if (trace.model.provider) out.model.provider = trace.model.provider;
    if (trace.model.name) out.model.name = trace.model.name;
  }
  if (trace.outcome && Object.keys(trace.outcome).length > 0) out.outcome = trace.outcome;
  if (trace.started_at) out.started_at = trace.started_at;
  if (trace.metadata) {
    const meta: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(trace.metadata))
      if (v !== undefined && v !== null) safeSet(meta, k, v);
    if (Object.keys(meta).length > 0) out.metadata = meta;
  }
  return out;
}

/** Earliest of a set of ISO timestamps. */
export function earliest(values: (string | undefined)[]): string | undefined {
  let best: string | undefined;
  for (const v of values) if (v && (best === undefined || v < best)) best = v;
  return best;
}

/**
 * Recognises one chat message in OpenAI/Anthropic (`{role, content}`), LangChain dict
 * (`{type:'human', data:{content}}` or flat `{type:'human', content}`) or LangChain serialised
 * (`{lc:1, id:[..., 'HumanMessage'], kwargs:{content}}`) form.
 */
export function normaliseMessage(
  m: unknown,
): { role: 'system' | 'user' | 'assistant' | 'tool'; msg: Record<string, unknown> } | undefined {
  if (!isRecord(m)) return undefined;
  if (Array.isArray(m.id) && isRecord(m.kwargs)) {
    const cls = asString(m.id[m.id.length - 1])?.replace(/Chunk$/, '');
    const role = mapRole(cls);
    return role ? { role, msg: m.kwargs } : undefined;
  }
  if (m.role !== undefined) {
    const role = mapRole(m.role);
    return role ? { role, msg: m } : undefined;
  }
  if (m.type !== undefined) {
    const role = mapRole(asString(m.type)?.replace(/Chunk$/, ''));
    if (!role) return undefined;
    return { role, msg: isRecord(m.data) ? m.data : m };
  }
  return undefined;
}

/**
 * Turns a message container into turns: a string (read as `fallbackRole`), one message, an array of
 * messages, a nested array (LangChain batches: the first batch is used), or `{messages: [...]}`.
 */
export function messagesToTurns(
  value: unknown,
  fallbackRole: 'user' | 'assistant',
  toolNames: Map<string, string>,
  ts: string | undefined,
): TraceTurn[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    return value.trim() === ''
      ? []
      : [{ role: fallbackRole, content: clip(value), ...(ts ? { timestamp: ts } : {}) }];
  }
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every(Array.isArray))
      return messagesToTurns(value[0], fallbackRole, toolNames, ts);
    return value.flatMap((m) => {
      const n = normaliseMessage(m);
      return n ? messageToTurns(n.msg, n.role, toolNames, ts) : [];
    });
  }
  if (isRecord(value)) {
    const n = normaliseMessage(value);
    if (n) return messageToTurns(n.msg, n.role, toolNames, ts);
    if (value.messages !== undefined) return messagesToTurns(value.messages, fallbackRole, toolNames, ts);
    if (Array.isArray(value.choices)) {
      const first = value.choices[0];
      if (isRecord(first) && first.message !== undefined)
        return messagesToTurns(first.message, fallbackRole, toolNames, ts);
    }
    for (const key of ['content', 'text', 'output', 'input', 'question', 'query', 'answer']) {
      const v = value[key];
      if (typeof v === 'string') return messagesToTurns(v, fallbackRole, toolNames, ts);
      if (key === 'output' && v !== undefined) return messagesToTurns(v, fallbackRole, toolNames, ts);
    }
  }
  return [];
}
