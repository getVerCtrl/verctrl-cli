import { existsSync } from 'node:fs';
import { glob, readFile, stat } from 'node:fs/promises';
import { basename, extname, matchesGlob } from 'node:path';
import {
  AgentLock,
  Config,
  hashText,
  hashValue,
  type Provider,
  type RulesFile,
  sha256Hex,
} from '@verctrl/core';
import type { ToolDef } from '@verctrl/llm';
import { parse } from 'yaml';
import { type FoundModel, modelFromEnv, modelsInSource, providerFor, spelled } from './models.js';
import { CLI } from './name.js';
import { git, gitBytes, type Repo, readJsonl, UsageError, writeFileEnsured, writeJsonl } from './repo.js';
import { appCode, modelFiles } from './scan.js';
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
        // A link to nowhere is no file.
        if ((await stat(repo.path(f)).catch(() => null))?.isFile()) out.push(f.split('\\').join('/'));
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
  /** The environment variable the app takes its model from, when it does. */
  modelEnv?: string;
  /** What that variable must hold for this model: some code writes the provider in front of the name. */
  modelValue?: string;
  /** Where the main model is now among those its file names, when the config says another place. */
  modelNth?: number;
  /** The endpoint of its model, for an OpenAI-compatible one. */
  baseUrl?: string;
}

export interface BuildOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * Which one says the model when it comes from the environment. `env`: what is set now (your working copy).
   * `lock`: what agent.lock recorded (an old version, or CI), then the default in its code: today's environment says
   * nothing about it, and is read only when neither names a model.
   */
  prefer?: 'env' | 'lock';
  /** Try this model in place of the app's own. */
  model?: { provider: Provider; name: string; base_url?: string };
}

interface AgentModel {
  provider: Provider;
  name?: string;
  env?: string;
  base_url?: string;
  prefixes?: FoundModel['prefixes'];
  nth?: number;
}

const distinct = (found: FoundModel[]) => [...new Set(found.map((m) => m.name))];

/**
 * Which of the models a file names is the main one. The config says its position, which moves when a model is added or
 * removed above it: the last snapshot says what was there. Null when that cannot be told.
 */
function mainModel(
  found: FoundModel[],
  nth: number,
  before: string[] | undefined,
  main?: string,
): number | null {
  if (!found.length) return null;
  const now = distinct(found);
  const there = found[nth - 1] ? nth - 1 : null;
  if (!before || now.join('\n') === before.join('\n')) return there;
  if (main && before.includes(main) && now.includes(main))
    return there !== null && found[there]?.name === main ? there : found.findIndex((m) => m.name === main);
  if (now.length === before.length && there !== null) return there;
  return found.length === 1 ? 0 : null;
}

/** The app's main model: pinned in the config, set in the environment, or written in the code. */
async function agentModel(
  src: SnapshotSource,
  config: Config,
  lock: AgentLock | null,
  opts: BuildOptions,
  warnings: string[],
): Promise<AgentModel> {
  const ref = config.components.model;
  const env = opts.env ?? process.env;
  // A custom endpoint may serve any name, so its provider stays.
  const as = (name: string, from: Provider = ref.provider) => (ref.base_url ? from : providerFor(name, from));
  const url = ref.base_url ? { base_url: ref.base_url } : {};
  if (ref.name) return { provider: as(ref.name), name: ref.name, ...url };

  const recorded = lock && !lock.model.name.startsWith('$') ? lock.model : null;
  const choose = (
    variable: string | undefined,
    literal: AgentModel | null,
    lockIsCurrent: boolean,
    found?: FoundModel,
  ): AgentModel | null => {
    const set = variable ? env[variable] : undefined;
    const e = set ? modelFromEnv(set, found) : null;
    const fromEnv = e
      ? { provider: e.provider ?? as(e.name, literal?.provider), name: e.name, prefixes: e.prefixes }
      : null;
    const fromLock =
      recorded && lockIsCurrent
        ? { provider: as(recorded.name, literal?.provider), name: recorded.name, prefixes: e?.prefixes }
        : null;
    const order = opts.prefer === 'lock' ? [fromLock, literal, fromEnv] : [fromEnv, literal, fromLock];
    return order.find((m) => m) ?? null;
  };

  if (ref.from) {
    const text = await src.read(ref.from);
    const found = text === null ? [] : modelsInSource(text, ref.from);
    const file = lock?.code?.find((f) => f.path === ref.from);
    const at = mainModel(found, ref.nth ?? 1, file?.models, recorded?.name);
    const main = at === null ? undefined : found[at];
    if (main && at !== null) {
      const literal: AgentModel = {
        provider: ref.base_url ? ref.provider : main.provider,
        name: main.name,
        ...(main.base_url ? { base_url: main.base_url } : url),
        ...(main.prefixes ? { prefixes: main.prefixes } : {}),
        nth: at + 1,
      };
      const variable = ref.name_env ?? main.env;
      if (!variable) return literal;
      // The lock still speaks for the file when the models in it are the same ones.
      const current =
        !!file &&
        (file.hash === hashText(text ?? '') || file.models.join('\n') === distinct(found).join('\n'));
      if (opts.prefer === 'lock' && recorded && !current)
        warnings.push(
          `agent.lock is older than ${ref.from} in the ${src.label}: its model was taken from the code (${main.name}), not from $${variable}. Commit with ${CLI} commit, so the one in use is recorded`,
        );
      const m = choose(variable, literal, current, main) as AgentModel;
      return {
        ...m,
        env: variable,
        nth: at + 1,
        prefixes: main.prefixes ?? m.prefixes,
        ...(literal.base_url ? { base_url: literal.base_url } : {}),
      };
    }
    // Never a guess, and never the recorded one: a switch would look like no change.
    if (!ref.name_env) {
      warnings.push(
        found.length
          ? `${ref.from} now names ${distinct(found).join(', ')}, and it is not clear which one answers your users: set components.model.nth in .verctrl/config.yaml (1 for the first)`
          : `no model name found in ${ref.from}: point components.model.from in .verctrl/config.yaml at the file that names it now, or set components.model.name`,
      );
      return { provider: ref.provider, ...url };
    }
  }
  const m = choose(ref.name_env, null, true);
  return {
    provider: m?.provider ?? ref.provider,
    ...(m ? { name: m.name } : {}),
    ...(m?.prefixes ? { prefixes: m.prefixes } : {}),
    ...(ref.name_env ? { env: ref.name_env } : {}),
    ...url,
  };
}

/**
 * The config with the source files that choose a model as they are now: new ones added, deleted ones taken out. `!path`
 * in components.code leaves a file out. Projects that do not track code are left alone.
 */
export async function withCode(repo: Repo, config: Config): Promise<Config> {
  const { model, code } = config.components;
  if (!model.from && !code?.length) return config;
  const src = workingTree(repo);
  const listed = code ?? [];
  const kept = listed.filter((p) => /[*?[{!]/.test(p) || existsSync(repo.path(p)));
  const covers = (p: string) =>
    [...kept, model.from ?? ''].some((k) => {
      const pattern = k.replace(/^!/, '');
      return pattern === p || matchesGlob(p, pattern) || p.startsWith(`${pattern.replace(/\/+$/, '')}/`);
    });
  const fresh = modelFiles(await appCode(src, await src.list('**/*')))
    .map((f) => f.path)
    .filter((p) => !covers(p))
    .slice(0, 40);
  if (!fresh.length && kept.length === listed.length) return config;
  return { ...config, components: { ...config.components, code: [...kept, ...fresh] } };
}

/** The source files in components.code, without those left out with `!`. */
async function codeFiles(src: SnapshotSource, config: Config): Promise<string[]> {
  const { model, code = [] } = config.components;
  const not = new Set(
    (await Promise.all(code.filter((p) => p.startsWith('!')).map((p) => src.list(p.slice(1))))).flat(),
  );
  const yes = code.filter((p) => !p.startsWith('!'));
  const all = (await Promise.all(yes.map((p) => src.list(p)))).flat().filter((p) => !not.has(p));
  return [...new Set([...(model.from ? await src.list(model.from) : []), ...all])].sort();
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
  opts: BuildOptions = {},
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

  const codePaths: string[] = [];
  for (const p of await codeFiles(src, config)) codePaths.push(...(await take(p)));

  const own = await agentModel(src, config, previous, opts, warnings);
  if (!own.name && c.model.from && !c.model.name_env) {
    const others = codePaths.filter((p) => p !== c.model.from && modelsInSource(files[p] ?? '', p).length);
    if (others.length) warnings.push(`files that name a model now: ${[...new Set(others)].join(', ')}`);
  }
  const model: AgentModel = opts.model
    ? {
        ...opts.model,
        ...(own.env ? { env: own.env } : {}),
        ...(own.prefixes ? { prefixes: own.prefixes } : {}),
        ...(own.nth ? { nth: own.nth } : {}),
        // Another company's model is not at the app's own endpoint.
        ...(own.base_url && !opts.model.base_url && opts.model.provider === own.provider
          ? { base_url: own.base_url }
          : {}),
      }
    : own;
  if (!model.name && !(c.model.from && !c.model.name_env))
    warnings.push(
      `model name is not set: ${c.model.name_env ? `export ${c.model.name_env}, or add it to .env` : 'set components.model.name'}`,
    );
  // Whatever the code or the config says, a key is not a model.
  const held = Object.entries(opts.env ?? process.env).find(
    ([k, v]) => v && v === model.name && /KEY|TOKEN|SECRET|PASSWORD/.test(k),
  );
  if (held)
    throw new UsageError(
      `the model name is the value of ${held[0]}, a secret: nothing was written. Fix components.model in .verctrl/config.yaml`,
    );
  const name = model.name ?? `$${c.model.name_env ?? 'MODEL'}`;
  const sameModel = previous && previous.model.provider === model.provider && previous.model.name === name;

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
      provider: model.provider,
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
    ...(codePaths.length
      ? {
          code: [...new Set(codePaths)].sort().map((p) => ({
            path: p,
            hash: hashText(files[p] ?? ''),
            models: distinct(modelsInSource(files[p] ?? '', p)),
          })),
        }
      : {}),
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
    ...(model.env ? { modelEnv: model.env, modelValue: spelled(model.prefixes, model.provider, name) } : {}),
    ...(model.nth && model.nth !== (c.model.nth ?? 1) ? { modelNth: model.nth } : {}),
    ...(model.base_url ? { baseUrl: model.base_url } : {}),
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

/**
 * The component files a config names, as they are in `src`. `path#name` stands for the whole source file.
 * `code: false` leaves out the app's own source files, which a checkout may restore but never delete.
 */
export async function componentFiles(
  src: SnapshotSource,
  config: Config,
  opts: { code?: boolean } = {},
): Promise<string[]> {
  const c = config.components;
  const refs = [...c.prompt, ...c.tools].map((r) => splitRef(r));
  const patterns = refs.filter(([, name]) => opts.code !== false || !name).map(([p]) => p);
  if (opts.code !== false) patterns.push(...(await codeFiles(src, config)));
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
