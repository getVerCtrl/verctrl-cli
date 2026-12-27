import { createHash } from 'node:crypto';
import type { Trace, TraceTurn } from '@verctrl/core';
import { parse } from 'csv-parse/sync';
import {
  asString,
  clip,
  type ImportResult,
  isRecord,
  mapRole,
  maybeJson,
  messagesToTurns,
  nonEmpty,
  normaliseArgs,
  pushTrace,
  safeSet,
  sanitize,
  toIso,
  Warnings,
} from './util.js';

/** One chat-log row after column normalisation. */
interface Row {
  conversation_id?: string;
  role?: string;
  content?: unknown;
  timestamp?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  tool_output?: unknown;
  tool_call_id?: unknown;
  outcome?: unknown;
  model?: unknown;
}

const COLUMN_ALIASES: Record<string, keyof Row> = {
  conversation_id: 'conversation_id',
  conversationid: 'conversation_id',
  conversation: 'conversation_id',
  session_id: 'conversation_id',
  thread_id: 'conversation_id',
  role: 'role',
  speaker: 'role',
  content: 'content',
  message: 'content',
  text: 'content',
  timestamp: 'timestamp',
  time: 'timestamp',
  created_at: 'timestamp',
  tool_name: 'tool_name',
  tool_input: 'tool_input',
  tool_args: 'tool_input',
  tool_output: 'tool_output',
  tool_result: 'tool_output',
  tool_call_id: 'tool_call_id',
  outcome: 'outcome',
  model: 'model',
};

function normaliseRow(raw: Record<string, unknown>): Row {
  const row: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const k =
      COLUMN_ALIASES[
        key
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, '_')
      ];
    if (k && row[k] === undefined) safeSet(row, k, value);
  }
  return row as Row;
}

function present(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  return typeof v !== 'string' || v.trim() !== '';
}

function parseOutcome(v: unknown): Record<string, unknown> | undefined {
  if (!present(v)) return undefined;
  const parsed = typeof v === 'string' ? maybeJson(v.trim()) : sanitize(v);
  if (isRecord(parsed)) return parsed;
  return { value: typeof v === 'string' ? v.trim() : parsed };
}

interface Conversation {
  id: string;
  turns: TraceTurn[];
  outcome?: Record<string, unknown>;
  model?: string;
  metadata?: Record<string, unknown>;
}

class Collector {
  readonly conversations = new Map<string, Conversation>();
  constructor(readonly warnings: Warnings) {}

  get(id: string): Conversation {
    let c = this.conversations.get(id);
    if (!c) {
      c = { id, turns: [] };
      this.conversations.set(id, c);
    }
    return c;
  }

  /** Adds one row; `where` labels warnings (e.g. "row 4"). */
  addRow(row: Row, where: string, convId?: string): void {
    const id = convId ?? nonEmpty(row.conversation_id)?.trim();
    if (!id) {
      this.warnings.add(`chat ${where}: missing conversation_id, skipped`);
      return;
    }
    const conv = this.get(id);
    const outcome = parseOutcome(row.outcome);
    if (outcome) conv.outcome = outcome;
    conv.model ??= nonEmpty(row.model);

    const rawTs = asString(row.timestamp)?.trim();
    const iso = toIso(row.timestamp);
    const timestamp = iso ?? (rawTs ? rawTs : undefined);
    const ts = timestamp ? { timestamp } : {};
    const role = mapRole(row.role);
    const hasTool = present(row.tool_name);
    const content =
      typeof row.content === 'string'
        ? row.content
        : present(row.content)
          ? JSON.stringify(sanitize(row.content))
          : '';

    if (!role && !hasTool) {
      this.warnings.add(`chat ${where}: unknown role ${JSON.stringify(asString(row.role) ?? null)}, skipped`);
      return;
    }

    if (hasTool && (present(row.tool_input) || role !== 'tool')) {
      const name = clip(String(row.tool_name).trim());
      const callId = nonEmpty(row.tool_call_id) ?? `${id}:${conv.turns.length}`;
      if (content.trim() !== '' && role && role !== 'tool')
        conv.turns.push({ role, content: clip(content), ...ts });
      const args = normaliseArgs(row.tool_input);
      conv.turns.push({
        role: 'tool_call',
        tool: { name, call_id: callId, ...(args !== undefined ? { args } : {}) },
        ...ts,
      });
      if (present(row.tool_output)) {
        conv.turns.push({
          role: 'tool_result',
          tool: { name, call_id: callId, result: maybeJson(row.tool_output) },
          ...ts,
        });
      }
      return;
    }

    if (role === 'tool') {
      const output = present(row.tool_output) ? row.tool_output : content;
      if (!present(output)) {
        this.warnings.add(`chat ${where}: tool row without output, skipped`);
        return;
      }
      const name = nonEmpty(row.tool_name)?.trim() ?? 'unknown';
      const callId = nonEmpty(row.tool_call_id) ?? this.lastOpenCall(conv, name);
      conv.turns.push({
        role: 'tool_result',
        tool: { name, ...(callId ? { call_id: callId } : {}), result: maybeJson(output) },
        ...ts,
      });
      return;
    }

    if (content.trim() === '') {
      this.warnings.add(`chat ${where}: empty content, skipped`);
      return;
    }
    conv.turns.push({ role: role!, content: clip(content), ...ts });
  }

  /** Call id of the latest tool call with this name that has no result yet. */
  private lastOpenCall(conv: Conversation, name: string): string | undefined {
    const answered = new Set(conv.turns.filter((t) => t.role === 'tool_result').map((t) => t.tool?.call_id));
    for (let i = conv.turns.length - 1; i >= 0; i--) {
      const t = conv.turns[i]!;
      if (
        t.role === 'tool_call' &&
        (name === 'unknown' || t.tool?.name === name) &&
        !answered.has(t.tool?.call_id)
      )
        return t.tool?.call_id;
    }
    return undefined;
  }

  finish(): ImportResult {
    const traces: Trace[] = [];
    for (const conv of this.conversations.values()) {
      const times = conv.turns.map((t) => (t.timestamp ? Date.parse(t.timestamp) : Number.NaN));
      let turns = conv.turns;
      if (turns.length > 0 && times.every((t) => !Number.isNaN(t))) {
        turns = turns
          .map((turn, i) => ({ turn, i, t: times[i]! }))
          .sort((a, b) => a.t - b.t || a.i - b.i)
          .map((x) => x.turn);
      }
      const first = turns.find((t) => t.timestamp && !Number.isNaN(Date.parse(t.timestamp)))?.timestamp;
      const trace: Trace = {
        id: `chat:${conv.id}`,
        source: 'chat',
        turns,
        ...(conv.model ? { model: { name: conv.model } } : {}),
        ...(conv.outcome ? { outcome: conv.outcome } : {}),
        ...(conv.metadata ? { metadata: conv.metadata } : {}),
      };
      if (first) trace.started_at = new Date(Date.parse(first)).toISOString();
      pushTrace(traces, trace, this.warnings);
    }
    return { traces, warnings: this.warnings.result() };
  }
}

/** Parses a chat log CSV with a header row (`conversation_id, role, content, timestamp`, ...). */
export function parseChatCsv(text: string): ImportResult {
  const warnings = new Warnings();
  const collector = new Collector(warnings);
  let records: Record<string, string>[];
  try {
    records = parse<Record<string, string>>(text, {
      columns: (header: string[]) => header.map((h) => h.trim().toLowerCase()),
      bom: true,
      relax_quotes: true,
      relax_column_count: true,
      skip_empty_lines: true,
      // Exports often mix line endings (a CRLF header over LF rows); accept all three.
      record_delimiter: ['\r\n', '\n', '\r'],
      skip_records_with_error: true,
      max_record_size: 4 * 1024 * 1024,
      on_skip: (err) => {
        warnings.add(`chat csv: malformed record skipped${err ? ` (${err.message})` : ''}`);
        return undefined;
      },
    });
  } catch (err) {
    warnings.add(`chat csv: could not parse (${err instanceof Error ? err.message : String(err)})`);
    return { traces: [], warnings: warnings.result() };
  }
  const header = records[0] ? Object.keys(records[0]) : [];
  if (records.length > 0) {
    const cols = new Set(Object.keys(normaliseRow(Object.fromEntries(header.map((h) => [h, 'x'])))));
    for (const required of ['conversation_id', 'role', 'content']) {
      if (!cols.has(required)) warnings.add(`chat csv: missing column ${required}`);
    }
  }
  records.forEach((rec, i) => {
    collector.addRow(normaliseRow(rec), `row ${i + 2}`);
  });
  return collector.finish();
}

/** Messages as a model API takes them: tool calls inside the assistant's message, content in blocks. */
const isApiMessage = (m: unknown) =>
  isRecord(m) &&
  (Array.isArray(m.tool_calls) ||
    Array.isArray(m.content) ||
    isRecord(m.function_call) ||
    Array.isArray(m.parts) ||
    ('tool_call_id' in m && !('tool_name' in m)));

/**
 * Parses a chat log in JSON: an array of rows (same fields as the CSV), or
 * `{ conversations: [{ id, messages: [{ role, content, timestamp, tool_name, ... }], outcome }] }`
 * (a bare array of such conversations is also accepted, and so is one conversation). Messages may be written the way
 * the model APIs take them, with or without an id for the conversation: `{ messages: [{ role, content, tool_calls }] }`.
 */
export function parseChatJson(json: unknown): ImportResult {
  const warnings = new Warnings();
  const collector = new Collector(warnings);
  let list = isRecord(json) && Array.isArray(json.conversations) ? json.conversations : json;
  if (isRecord(list) && Array.isArray(list.messages)) list = [list];
  if (!Array.isArray(list)) {
    warnings.add('chat json: expected an array of rows or { conversations: [...] }');
    return { traces: [], warnings: warnings.result() };
  }
  // A bare list of messages is one conversation; a list of such lists is several.
  const bare = (v: unknown): v is unknown[] =>
    Array.isArray(v) &&
    v.some((m) => isRecord(m) && 'role' in m) &&
    v.every((m) => isRecord(m) && !Array.isArray(m.messages) && !normaliseRow(m).conversation_id);
  if (bare(list)) list = [{ messages: list }];
  (list as unknown[]).forEach((entry, i) => {
    const item = bare(entry) ? { messages: entry } : entry;
    if (!isRecord(item)) {
      warnings.add(`chat json: record ${i} is not an object, skipped`);
      return;
    }
    if (Array.isArray(item.messages)) {
      // Without an id, the conversation is named after what it says, so importing it twice changes nothing.
      const id =
        nonEmpty(item.id) ??
        nonEmpty(item.conversation_id) ??
        createHash('sha256').update(JSON.stringify(item.messages)).digest('hex').slice(0, 12);
      if (!nonEmpty(item.id) && !nonEmpty(item.conversation_id) && collector.conversations.has(id)) return;
      const conv = collector.get(id.trim());
      if (item.messages.some(isApiMessage)) {
        conv.turns.push(...messagesToTurns(item.messages, 'user', new Map(), undefined));
      } else
        item.messages.forEach((m, j) => {
          if (!isRecord(m)) {
            warnings.add(`chat json: conversation ${id} message ${j} is not an object, skipped`);
            return;
          }
          collector.addRow(normaliseRow(m), `conversation ${id} message ${j}`, id.trim());
        });
      const outcome = parseOutcome(item.outcome);
      if (outcome) conv.outcome = outcome;
      conv.model ??= nonEmpty(item.model);
      if (isRecord(item.metadata)) conv.metadata = sanitize(item.metadata) as Record<string, unknown>;
      return;
    }
    collector.addRow(normaliseRow(item), `record ${i}`);
  });
  return collector.finish();
}
