import type { EpisodeTurn, Scenario } from '@verctrl/core';

export interface ToolCallView {
  index: number;
  name: string;
  args: Record<string, unknown>;
  result: unknown;
}

export function toolCalls(t: EpisodeTurn[]): ToolCallView[] {
  const out: ToolCallView[] = [];
  t.forEach((turn, index) => {
    if (turn.role === 'tool_call' && turn.tool) {
      const res = t
        .slice(index + 1)
        .find((x) => x.role === 'tool_result' && x.tool?.call_id === turn.tool?.call_id);
      out.push({
        index,
        name: turn.tool.name,
        args: (turn.tool.args && typeof turn.tool.args === 'object' ? turn.tool.args : {}) as Record<
          string,
          unknown
        >,
        result: res?.tool?.result,
      });
    }
  });
  return out;
}

export function assistantReplies(t: EpisodeTurn[]): { index: number; text: string; userText: string }[] {
  const out: { index: number; text: string; userText: string }[] = [];
  let lastUser = '';
  t.forEach((turn, index) => {
    if (turn.role === 'user') lastUser = turn.content ?? '';
    if (turn.role === 'assistant' && turn.content?.trim())
      out.push({ index, text: turn.content, userText: lastUser });
  });
  return out;
}

/** Reads a dotted path (`order.delivered_days_ago`) from a value, searching one level of nesting when absent. */
export function readPath(v: unknown, path: string): unknown {
  let cur: unknown = v;
  for (const k of path.split('.')) {
    if (cur && typeof cur === 'object' && k in (cur as Record<string, unknown>))
      cur = (cur as Record<string, unknown>)[k];
    else {
      cur = undefined;
      break;
    }
  }
  if (cur !== undefined || path.includes('.') || !v || typeof v !== 'object') return cur;
  for (const inner of Object.values(v as Record<string, unknown>)) {
    if (inner && typeof inner === 'object' && path in (inner as Record<string, unknown>)) {
      return (inner as Record<string, unknown>)[path];
    }
  }
  return undefined;
}

export function compare(a: unknown, op: string, b: unknown): boolean {
  const na = typeof a === 'string' && /^-?\d+(\.\d+)?$/.test(a) ? Number(a) : a;
  switch (op) {
    case '>':
      return typeof na === 'number' && na > Number(b);
    case '>=':
      return typeof na === 'number' && na >= Number(b);
    case '<':
      return typeof na === 'number' && na < Number(b);
    case '<=':
      return typeof na === 'number' && na <= Number(b);
    case '==':
      return na === b || String(na) === String(b);
    case '!=':
      return !(na === b || String(na) === String(b));
    default:
      return false;
  }
}

/** A scenario's recorded conversation as an episode transcript, to score rules on real chats. */
export function recordedTranscript(s: Scenario): EpisodeTurn[] {
  let n = 0;
  return s.recorded.flatMap((t): EpisodeTurn[] => {
    if (t.role === 'system') return [];
    if (t.role === 'tool_call' || t.role === 'tool_result') {
      const id = t.tool?.call_id ?? `r${t.role === 'tool_call' ? ++n : n}`;
      return [
        {
          role: t.role,
          tool: { name: t.tool?.name ?? 'unknown', call_id: id, args: t.tool?.args, result: t.tool?.result },
          provenance: 'recorded',
        },
      ];
    }
    return [
      { role: t.role, ...(t.content !== undefined ? { content: t.content } : {}), provenance: 'recorded' },
    ];
  });
}
