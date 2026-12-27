import { parseChatCsv, parseChatJson } from './chat.js';
import { parseLangfuse } from './langfuse.js';
import { parseLangsmith } from './langsmith.js';
import { parseOtel } from './otel.js';
import { type ImportResult, isRecord, MAX_INPUT_CHARS, stripBom, type TraceFormat, tryJson } from './util.js';

export { parseChatCsv, parseChatJson } from './chat.js';
export { parseLangfuse } from './langfuse.js';
export { parseLangsmith } from './langsmith.js';
export { parseOtel } from './otel.js';
export {
  type ImportResult,
  MAX_CONTENT_CHARS,
  MAX_INPUT_CHARS,
  MAX_TRACES,
  MAX_TURNS_PER_TRACE,
  MAX_WARNINGS,
  type TraceFormat,
} from './util.js';

function extension(fileName: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(fileName);
  return m ? m[1]!.toLowerCase() : '';
}

/** Classifies one parsed JSON record (or the first element of an array). */
function classify(value: unknown): TraceFormat | null {
  if (Array.isArray(value)) {
    const first = value.find((v) => isRecord(v) || Array.isArray(v));
    return first ? classify(first) : null;
  }
  if (!isRecord(value)) return null;
  if (Array.isArray(value.resourceSpans) || Array.isArray(value.scopeSpans)) return 'otel';
  if (Array.isArray(value.conversations)) return 'chat';
  if (Array.isArray(value.data)) return classify(value.data) === 'langfuse' ? 'langfuse' : null;
  if (typeof value.run_type === 'string' || 'parent_run_id' in value || 'dotted_order' in value)
    return 'langsmith';
  if (Array.isArray(value.observations) || Array.isArray(value.scores)) return 'langfuse';
  if (typeof value.traceId === 'string' && typeof value.type === 'string' && 'startTime' in value)
    return 'langfuse';
  if ('conversation_id' in value && 'role' in value) return 'chat';
  // One conversation as the model APIs write it: { messages: [{ role, content, tool_calls }] }, or the bare list.
  if (Array.isArray(value.messages) && value.messages.some((m) => isRecord(m) && 'role' in m)) return 'chat';
  if (typeof value.role === 'string' && ('content' in value || 'tool_calls' in value)) return 'chat';
  return null;
}

const CSV_HEADER =
  /^﻿?[^\n]*\bconversation[_ ]?id\b[^\n]*\brole\b|^﻿?[^\n]*\brole\b[^\n]*\bconversation[_ ]?id\b/i;

/**
 * Guesses the format of an export from its file name and content. Content decides; the file name
 * only breaks ties. Returns null when the text matches no known format.
 */
export function detectFormat(fileName: string, text: string): TraceFormat | null {
  const ext = extension(fileName);
  const body = stripBom(text).trimStart();
  if (ext === 'csv' || ext === 'tsv') return 'chat';

  if (body.startsWith('{') || body.startsWith('[')) {
    const whole = body.length <= MAX_INPUT_CHARS ? tryJson(body) : { ok: false as const };
    if (whole.ok) {
      const kind = classify(whole.value);
      if (kind) return kind;
    } else {
      // JSON Lines: look at the first few records.
      for (const line of body.split(/\r?\n/, 20)) {
        if (line.trim() === '') continue;
        const rec = tryJson(line);
        if (!rec.ok) continue;
        const kind = classify(rec.value);
        if (kind) return kind;
      }
    }
  } else if (CSV_HEADER.test(body.slice(0, 4096))) {
    return 'chat';
  }

  const name = fileName.toLowerCase();
  if (name.includes('langsmith')) return 'langsmith';
  if (name.includes('langfuse')) return 'langfuse';
  if (name.includes('otel') || name.includes('otlp')) return 'otel';
  return null;
}

function parseJsonOrLines(text: string, warnings: string[]): unknown {
  const body = stripBom(text).trim();
  const whole = tryJson(body);
  if (whole.ok) return whole.value;
  const lines = body.split(/\r?\n/);
  const firstLine = lines.find((l) => l.trim() !== '') ?? '';
  if (!tryJson(firstLine).ok) {
    warnings.push('input is not valid JSON or JSON Lines');
    return [];
  }
  const records: unknown[] = [];
  let bad = 0;
  lines.forEach((line, i) => {
    if (line.trim() === '') return;
    const rec = tryJson(line);
    if (rec.ok) records.push(rec.value);
    else if (bad++ < 50) warnings.push(`line ${i + 1}: not valid JSON, skipped`);
  });
  if (bad > 50) warnings.push(`${bad - 50} more invalid lines skipped`);
  return records;
}

/**
 * Imports traces from export text in the given format. For 'chat', CSV or JSON is chosen by file
 * extension, falling back to the content. OTel and Langfuse accept a single JSON document or JSON
 * Lines (one document per line).
 */
export function importTraces(text: string, format: TraceFormat, fileName?: string): ImportResult {
  if (text.length > MAX_INPUT_CHARS) {
    return {
      traces: [],
      warnings: [`input is ${text.length} characters, over the ${MAX_INPUT_CHARS} limit`],
    };
  }
  const pre: string[] = [];
  let result: ImportResult;
  switch (format) {
    case 'langsmith':
      result = parseLangsmith(text);
      break;
    case 'otel': {
      const value = parseJsonOrLines(text, pre);
      result = parseOtel(Array.isArray(value) ? value.flatMap((v) => (isRecord(v) ? [v] : [])) : value);
      break;
    }
    case 'langfuse': {
      const value = parseJsonOrLines(text, pre);
      result = parseLangfuse(value);
      break;
    }
    case 'chat': {
      const ext = extension(fileName ?? '');
      const body = stripBom(text).trimStart();
      const json =
        ext === 'json' ||
        ext === 'jsonl' ||
        (ext !== 'csv' && (body.startsWith('{') || body.startsWith('[')));
      result = json ? parseChatJson(parseJsonOrLines(text, pre)) : parseChatCsv(text);
      break;
    }
    default:
      return { traces: [], warnings: [`unknown format ${String(format)}`] };
  }
  return { traces: result.traces, warnings: [...pre, ...result.warnings] };
}
