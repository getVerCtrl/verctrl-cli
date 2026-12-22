import type { AgentLock } from './schemas.js';
import { type ChangeSize, type ChangeType, modelFamily } from './taxonomy.js';

export interface DiffEntry {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  before?: unknown;
  after?: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Arrays of objects with a `name` or `id` are diffed by that key, so reordering is not a change. */
function keyOf(item: unknown): string | null {
  if (isObj(item)) {
    if (typeof item.name === 'string') return item.name;
    if (typeof item.id === 'string') return item.id;
    if (typeof item.path === 'string') return item.path;
  }
  return null;
}

/** Structural diff of two plain values (lockfiles), path-addressed. */
export function structuralDiff(a: unknown, b: unknown, path = ''): DiffEntry[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (isObj(a) && isObj(b)) {
    const out: DiffEntry[] = [];
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const p = path ? `${path}.${k}` : k;
      if (!(k in a)) out.push({ path: p, kind: 'added', after: b[k] });
      else if (!(k in b)) out.push({ path: p, kind: 'removed', before: a[k] });
      else out.push(...structuralDiff(a[k], b[k], p));
    }
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b) && [...a, ...b].every((x) => keyOf(x) !== null)) {
    const ma = new Map(a.map((x) => [keyOf(x) as string, x]));
    const mb = new Map(b.map((x) => [keyOf(x) as string, x]));
    const out: DiffEntry[] = [];
    for (const k of [...new Set([...ma.keys(), ...mb.keys()])].sort()) {
      const p = `${path}[${k}]`;
      if (!ma.has(k)) out.push({ path: p, kind: 'added', after: mb.get(k) });
      else if (!mb.has(k)) out.push({ path: p, kind: 'removed', before: ma.get(k) });
      else out.push(...structuralDiff(ma.get(k), mb.get(k), p));
    }
    return out;
  }
  if (a === undefined) return [{ path, kind: 'added', after: b }];
  if (b === undefined) return [{ path, kind: 'removed', before: a }];
  return [{ path, kind: 'changed', before: a, after: b }];
}

export interface TextSizes {
  /** Size class of the prompt edit, computed from the stored prompt texts. */
  prompt?: ChangeSize;
  /** Size class of the knowledge update. */
  knowledge?: ChangeSize;
}

/** Maps a pair of agent locks to the fixed change taxonomy (SPEC section 18). */
export function changeTypes(a: AgentLock, b: AgentLock, sizes: TextSizes = {}): ChangeType[] {
  const out: ChangeType[] = [];
  if (a.model.provider !== b.model.provider || modelFamily(a.model.name) !== modelFamily(b.model.name)) {
    out.push({
      type: 'model.swap',
      from_provider: a.model.provider,
      from_family: modelFamily(a.model.name),
      to_provider: b.model.provider,
      to_family: modelFamily(b.model.name),
    });
  } else if (a.model.name !== b.model.name) {
    out.push({ type: 'model.version' });
  }
  if (JSON.stringify(a.model.params) !== JSON.stringify(b.model.params)) out.push({ type: 'model.params' });
  if (a.prompt.system !== b.prompt.system) out.push({ type: 'prompt.edit', size: sizes.prompt ?? 'medium' });

  const ta = new Map(a.tools.map((t) => [t.name, t]));
  const tb = new Map(b.tools.map((t) => [t.name, t]));
  if ([...tb.keys()].some((k) => !ta.has(k))) out.push({ type: 'tools.add' });
  if ([...ta.keys()].some((k) => !tb.has(k))) out.push({ type: 'tools.remove' });
  if ([...tb].some(([k, t]) => ta.has(k) && ta.get(k)?.schema !== t.schema))
    out.push({ type: 'tools.schema_change' });

  if (JSON.stringify(a.knowledge) !== JSON.stringify(b.knowledge)) {
    out.push({ type: 'knowledge.update', size: sizes.knowledge ?? 'medium' });
  }
  if (JSON.stringify(a.context) !== JSON.stringify(b.context)) out.push({ type: 'context.policy_change' });
  if (JSON.stringify(a.config) !== JSON.stringify(b.config)) out.push({ type: 'config.change' });
  if (a.deps.lockfile !== b.deps.lockfile) out.push({ type: 'deps.change' });
  return out;
}
