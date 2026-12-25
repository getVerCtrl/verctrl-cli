import { existsSync } from 'node:fs';
import { glob, readFile, stat } from 'node:fs/promises';
import { basename, extname, matchesGlob } from 'node:path';
import { AgentLock, Config, hashText, hashValue, type RulesFile, sha256Hex } from '@verctrl/core';
import type { ToolDef } from '@verctrl/llm';
import { parse } from 'yaml';
import { git, gitBytes, type Repo, readJsonl, UsageError, writeFileEnsured, writeJsonl } from './repo.js';
import { type Literal, readSourceValue, splitRef } from './source-values.js';

/** Where a snapshot's files come from: the working tree, a git ref, or a stored blob manifest. */
export interface SnapshotSource {
  label: string;
  /** Set when the files come from git: the full commit id. */
  commit?: string;
  /** Set for a stored snapshot: the files it holds. */
  files?: string[];
  read(path: string): Promise<string | null>;
  bytes(path: string): Promise<Buffer | null>;
  list(pattern: string): Promise<string[]>;
}

async function asText(this: SnapshotSource, p: string): Promise<string | null> {
  return (await this.bytes(p))?.toString('utf8') ?? null;
}

export function workingTree(repo: Repo): SnapshotSource {
  return {
    label: 'working tree',
    read: asText,
    async bytes(p) {
      return readFile(repo.path(p)).catch(() => null);
    },
    async list(pattern) {
      if (!/[*?[{]/.test(pattern)) {
        if (!existsSync(repo.path(pattern))) return [];
        if ((await stat(repo.path(pattern))).isDirectory())
          return this.list(`${pattern.replace(/\/+$/, '')}/**/*`);
        return [pattern];
      }
      const out: string[] = [];
      for await (const f of glob(pattern, {
        cwd: repo.root,
        exclude: (n) => n === 'node_modules' || n === '.git',
      })) {
        if ((await stat(repo.path(f))).isFile()) out.push(f.split('\\').join('/'));
      }
      return out.sort();
    },
  };
}

export async function gitRef(repo: Repo, ref: string): Promise<SnapshotSource> {
  const commit = await git(repo.root, ['rev-parse', '--verify', `${ref}^{commit}`]).catch(() => {
    throw new UsageError(`unknown git ref or snapshot: ${ref}`);
  });
  // Both commands run in the project folder, which may be a subfolder of the git repository: paths are relative to it.
  const tree = (await gitBytes(repo.root, ['ls-tree', '-r', '-z', commit])).toString('utf8').split('\0');
  const files = tree.filter((l) => l.includes(' blob ')).map((l) => l.slice(l.indexOf('\t') + 1));
  return {
    label: `git ${ref} (${commit.slice(0, 7)})`,
    commit,
    read: asText,
    async bytes(p) {
      return files.includes(p) ? gitBytes(repo.root, ['show', `${commit}:./${p}`]) : null;
    },
    async list(pattern) {
      const dir = pattern.replace(/\/+$/, '');
      return files.filter((f) => f === pattern || matchesGlob(f, pattern) || f.startsWith(`${dir}/`)).sort();
    },
  };
}

export function blobSource(repo: Repo, manifest: SnapshotManifest): SnapshotSource {
  return {
    label: `snapshot ${manifest.hash.slice(7, 12)}`,
    // `path#name` entries are values read from a source file; the file itself is stored too.
    files: Object.keys(manifest.files).filter((f) => !f.includes('#')),
    read: asText,
    async bytes(p) {
      const h = manifest.files[p] ?? manifest.setup?.[p];
      return h ? readBlob(repo, h) : null;
    },
    async list(pattern) {
      const dir = pattern.replace(/\/+$/, '');
      return Object.keys(manifest.files)
        .filter((f) => f === pattern || matchesGlob(f, pattern) || f.startsWith(`${dir}/`))
        .sort();
    },
  };
}

/** Tool definitions in Anthropic, OpenAI (nested or flat) shape, single or arrays. */
export function parseToolFile(content: string, path: string): (ToolDef & { version?: string })[] {
  let raw: unknown;
  try {
    raw = /\.ya?ml$/.test(path) ? parse(content) : JSON.parse(content);
  } catch {
    return [];
  }
  return parseToolValue(raw);
}

/** Tool definitions from an already-parsed value (a tool file, or a tool list written in source code). */
export function parseToolValue(raw: unknown): (ToolDef & { version?: string })[] {
  const items = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { tools?: unknown }).tools)
      ? (raw as { tools: unknown[] }).tools
      : [raw];
  const out: (ToolDef & { version?: string })[] = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    const fn = (
      o.type === 'function' && o.function && typeof o.function === 'object' ? o.function : o
    ) as Record<string, unknown>;
    const name = typeof fn.name === 'string' ? fn.name : null;
    const schema = (fn.input_schema ?? fn.parameters ?? fn.inputSchema) as
      | Record<string, unknown>
      | undefined;
    if (!name || !schema || typeof schema !== 'object') continue;
    out.push({
      name,
      ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
      input_schema: schema,
      ...(typeof o.version === 'string'
        ? { version: o.version }
        : typeof fn.version === 'string'
          ? { version: fn.version }
          : {}),
    });
  }
  return out;
}

export interface BuiltSnapshot {
  lock: AgentLock;
  hash: string;
  /** Every file the lock was built from, by repo-relative path. */
  files: Record<string, string>;
  /** The same files as they are on disk; `files` holds them as text. */
  bytes: Record<string, Buffer>;
  tools: ToolDef[];
  system: string;
  knowledge: string;
  warnings: string[];
}

function countDocuments(path: string, content: string): number {
  if (/\.json$/.test(path)) {
    try {
      const v = JSON.parse(content) as unknown;
      if (Array.isArray(v)) return v.length;
      if (v && typeof v === 'object') {
        const arr = Object.values(v).find(Array.isArray);
        if (arr) return arr.length;
      }
    } catch {
      return 1;
    }
  }
  if (/\.jsonl$/.test(path)) return content.split('\n').filter((l) => l.trim()).length;
  return 1;
}

/** Re-reads the agent's components and builds agent.lock (SPEC section 7). */
export async function buildSnapshot(
  src: SnapshotSource,
  config: Config,
  rules: RulesFile,
  previous: AgentLock | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BuiltSnapshot> {
  const files: Record<string, string> = {};
  const bytes: Record<string, Buffer> = {};
  const warnings: string[] = [];
  const c = config.components;
  const take = async (pattern: string) => {
    const paths = await src.list(pattern);
    if (!paths.length) warnings.push(`no files match ${pattern}`);
    for (const p of paths) {
      const b = await src.bytes(p);
      if (b === null) throw new UsageError(`cannot read ${p} from the ${src.label}`);
      bytes[p] = b;
      files[p] = b.toString('utf8');
    }
    return paths;
  };

  // `path#name`: a value written in the agent's own code (a prompt string, a tool list), read statically.
  const fromSource = async (ref: string): Promise<{ path: string; value: Literal } | null> => {
    const [path, name] = splitRef(ref);
    const b = await src.bytes(path);
    if (b === null) {
      warnings.push(`${path} not found`);
      return null;
    }
    const text = b.toString('utf8');
    bytes[path] = b;
    files[path] = text;
    const value = readSourceValue(text, name as string);
    if (value === undefined) {
      warnings.push(
        `${ref}: ${name} is not a plain literal in ${path} (a string, or a list of tool objects). Point at a file instead, or keep the value a literal.`,
      );
      return null;
    }
    return { path, value };
  };

  const promptPaths: string[] = [];
  const promptParts: string[] = [];
  for (const ref of c.prompt) {
    if (splitRef(ref)[1]) {
      const got = await fromSource(ref);
      if (!got) continue;
      if (typeof got.value !== 'string') {
        warnings.push(`${ref} is not a string`);
        continue;
      }
      promptPaths.push(ref);
      files[ref] = got.value;
      promptParts.push(got.value);
    } else
      for (const p of await take(ref)) {
        promptPaths.push(p);
        promptParts.push(files[p] ?? '');
      }
  }
  const system = promptParts.join('\n\n');
  const contextPaths = (await Promise.all(c.context.map(take))).flat();
  const tools: (ToolDef & { version?: string })[] = [];
  for (const ref of c.tools.filter((t) => splitRef(t)[1])) {
    const got = await fromSource(ref);
    if (!got) continue;
    const parsed = parseToolValue(got.value);
    if (!parsed.length) warnings.push(`${ref} holds no tool definitions`);
    tools.push(...parsed);
  }
  const toolPaths = (await Promise.all(c.tools.filter((t) => !splitRef(t)[1]).map(take))).flat();
  for (const p of toolPaths) {
    const parsed = parseToolFile(files[p] ?? '', p);
    if (!parsed.length) warnings.push(`${p} holds no tool definitions`);
    tools.push(...parsed);
  }
  tools.sort((a, b) => a.name.localeCompare(b.name));

  const knowledge: AgentLock['knowledge'] = [];
  let knowledgeText = '';
  for (const k of c.knowledge) {
    const paths = await take(k.path);
    const hashes = paths.map((p) => `${p}:${hashText(files[p] ?? '')}`).sort();
    knowledge.push({
      id: k.id ?? basename(k.path, extname(k.path)),
      documents: paths.reduce((n, p) => n + countDocuments(p, files[p] ?? ''), 0),
      snapshot: hashValue(hashes),
    });
    knowledgeText += paths.map((p) => files[p] ?? '').join('\n');
  }
  let depsHash: string | null = null;
  if (c.deps) {
    const d = await src.read(c.deps);
    if (d !== null) depsHash = hashText(d);
    else warnings.push(`dependency lockfile ${c.deps} not found`);
  }

  const modelName = c.model.name ?? (c.model.name_env ? env[c.model.name_env] : undefined);
  if (!modelName)
    warnings.push(
      `model name is not set: ${c.model.name_env ? `export ${c.model.name_env}` : 'set components.model.name'}`,
    );
  const name = modelName ?? `$${c.model.name_env ?? 'MODEL'}`;
  const sameModel = previous && previous.model.provider === c.model.provider && previous.model.name === name;

  const promptHash = promptPaths.length ? hashText(system) : null;
  let version = previous?.prompt.version ?? 'v1';
  if (previous && previous.prompt.system !== promptHash) {
    const n = Number(/^v(\d+)$/.exec(previous.prompt.version)?.[1] ?? '0');
    version = `v${n + 1}`;
  }

  const lock = AgentLock.parse({
    version: 1,
    agent: config.agent,
    model: {
      provider: c.model.provider,
      name,
      pinned_at: sameModel ? previous.model.pinned_at : new Date().toISOString().slice(0, 10),
      params: c.model.params,
    },
    prompt: {
      system: promptHash,
      version,
      files: promptPaths.map((p) => ({ path: p, hash: hashText(files[p] ?? '') })),
    },
    tools: tools.map((t) => ({
      name: t.name,
      version: t.version ?? previous?.tools.find((x) => x.name === t.name)?.version ?? '1.0',
      schema: hashValue({ name: t.name, description: t.description ?? '', input_schema: t.input_schema }),
    })),
    knowledge,
    context: {
      policies: contextPaths.map((p) => ({ name: basename(p, extname(p)), hash: hashText(files[p] ?? '') })),
    },
    config: c.config,
    deps: { lockfile: depsHash },
    evals: {
      rules: rules.rules.length,
      hash: rules.rules.length
        ? hashValue(
            rules.rules.map((r) => ({ id: r.id, text: r.text, compiled: r.compiled, severity: r.severity })),
          )
        : null,
    },
  });
  return {
    lock,
    hash: hashValue(lock),
    files,
    bytes,
    tools: tools.map(({ version: _v, ...t }) => t),
    system: [system, ...contextPaths.map((p) => files[p] ?? '')].filter(Boolean).join('\n\n'),
    knowledge: knowledgeText,
    warnings,
  };
}

// ---------- blob store and snapshot index ----------

export interface SnapshotManifest {
  hash: string;
  lock: AgentLock;
  files: Record<string, string>;
  /** The config and rules it was made with (not part of its hash), so checkout restores them too. */
  setup?: Record<string, string>;
}
export interface SnapshotEntry {
  hash: string;
  parent: string | null;
  message: string;
  at: string;
  git_commit?: string;
}

const blobPath = (repo: Repo, hash: string) => {
  const hex = hash.replace(/^sha256:/, '');
  return repo.path('.verctrl', 'blobs', hex.slice(0, 2), hex);
};

export const SETUP_FILES = ['.verctrl/config.yaml', '.verctrl/rules.yaml'];

/** The component files a config names, as they are in `src`. `path#name` stands for the whole source file. */
export async function componentFiles(src: SnapshotSource, config: Config): Promise<string[]> {
  const c = config.components;
  const patterns = [...c.prompt, ...c.tools].map((r) => splitRef(r)[0]);
  const all = [...patterns, ...c.context, ...c.knowledge.map((k) => k.path)];
  return [...new Set((await Promise.all(all.map((p) => src.list(p)))).flat())].sort();
}

/** The config stored with a snapshot or commit, when it has a valid one. */
export async function configAt(src: SnapshotSource, fallback: Config): Promise<Config> {
  const raw = await src.read('.verctrl/config.yaml');
  if (!raw) return fallback;
  const r = Config.safeParse(parse(raw));
  return r.success ? r.data : fallback;
}

export async function hasBlob(repo: Repo, content: Buffer): Promise<boolean> {
  return existsSync(blobPath(repo, sha256Hex(content)));
}

export async function writeBlob(repo: Repo, content: string | Buffer): Promise<string> {
  const hash = `sha256:${sha256Hex(content)}`;
  const p = blobPath(repo, hash);
  if (!existsSync(p)) await writeFileEnsured(p, content);
  return hash;
}

export async function readBlob(repo: Repo, hash: string): Promise<Buffer | null> {
  return readFile(blobPath(repo, hash)).catch(() => null);
}

const indexPath = (repo: Repo) => repo.path('.verctrl', 'blobs', 'snapshots.jsonl');

export async function snapshotIndex(repo: Repo): Promise<SnapshotEntry[]> {
  return readJsonl<SnapshotEntry>(indexPath(repo));
}

export async function storeSnapshot(
  repo: Repo,
  built: BuiltSnapshot,
  message: string,
  gitCommit?: string,
): Promise<SnapshotEntry> {
  const files: Record<string, string> = {};
  for (const [p, content] of Object.entries({ ...built.files, ...built.bytes }))
    files[p] = await writeBlob(repo, content);
  const setup: Record<string, string> = {};
  for (const p of SETUP_FILES) {
    const b = await workingTree(repo).bytes(p);
    if (b) setup[p] = await writeBlob(repo, b);
  }
  const manifest: SnapshotManifest = { hash: built.hash, lock: built.lock, files, setup };
  await writeFileEnsured(blobPath(repo, `${built.hash}.manifest`), JSON.stringify(manifest));
  const index = await snapshotIndex(repo);
  const parent = index.at(-1)?.hash ?? null;
  const entry: SnapshotEntry = {
    hash: built.hash,
    parent,
    message,
    at: new Date().toISOString(),
    ...(gitCommit ? { git_commit: gitCommit } : {}),
  };
  if (index.at(-1)?.hash !== built.hash) await writeJsonl(indexPath(repo), [...index, entry]);
  return entry;
}

export async function readManifest(repo: Repo, hash: string): Promise<SnapshotManifest | null> {
  const raw = await readFile(blobPath(repo, `${hash}.manifest`), 'utf8').catch(() => null);
  return raw ? (JSON.parse(raw) as SnapshotManifest) : null;
}

/** Resolves a snapshot hash (full or 5+ char prefix) from the index, or null. */
export async function findSnapshot(repo: Repo, ref: string): Promise<SnapshotManifest | null> {
  const hex = ref.replace(/^sha256:/, '').replace(/^agent@/, '');
  if (!/^[0-9a-f]{5,64}$/.test(hex)) return null;
  const matches = (await snapshotIndex(repo)).filter((e) => e.hash.slice(7).startsWith(hex));
  const unique = [...new Set(matches.map((m) => m.hash))];
  if (unique.length > 1)
    throw new UsageError(
      `snapshot prefix ${hex} is ambiguous: ${unique.map((h) => h.slice(7, 19)).join(', ')}`,
    );
  return unique[0] ? readManifest(repo, unique[0]) : null;
}

export async function readLockFrom(src: SnapshotSource): Promise<AgentLock | null> {
  const raw = await src.read('agent.lock');
  if (!raw) return null;
  return AgentLock.parse(parse(raw));
}

/** A snapshot ref is a stored hash, or a git ref whose agent.lock and files are read from git. */
export async function resolveSource(
  repo: Repo,
  ref: string,
): Promise<{ source: SnapshotSource; lock: AgentLock | null }> {
  const m = await findSnapshot(repo, ref);
  if (m) return { source: blobSource(repo, m), lock: m.lock };
  if (!repo.git) throw new UsageError(`no snapshot ${ref}, and this is not a git repository`);
  const source = await gitRef(repo, ref);
  return { source, lock: await readLockFrom(source) };
}
