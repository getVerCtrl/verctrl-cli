import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Config, RulesFile } from '@verctrl/core';
import { parse, stringify } from 'yaml';
import { CLI } from './name.js';

const run = promisify(execFile);

export class UsageError extends Error {}

export interface Repo {
  root: string;
  git: boolean;
  dir: string;
  path(...p: string[]): string;
}

/** The repo root: nearest directory verCtrl was set up in, else the git root, else the working directory. */
export async function findRepo(cwd = process.cwd()): Promise<Repo> {
  let d = resolve(cwd);
  let found: string | null = null;
  for (;;) {
    if (['config.yaml', 'history/store'].some((f) => existsSync(join(d, '.verctrl', f)))) {
      found = d;
      break;
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  const gitRoot = await git(cwd, ['rev-parse', '--show-toplevel']).catch(() => null);
  const root = found ?? gitRoot ?? resolve(cwd);
  const isGit = (await git(root, ['rev-parse', '--is-inside-work-tree']).catch(() => 'false')) === 'true';
  return { root, git: isGit, dir: join(root, '.verctrl'), path: (...p) => join(root, ...p) };
}

const MANIFESTS = ['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'Gemfile'];

/** Where `verctrl init` sets up: the app in this folder when it is one, even inside a larger repository. */
export async function initRepo(cwd = process.cwd()): Promise<Repo> {
  const here = resolve(cwd);
  const repo = await findRepo(here);
  if (repo.root === here || !MANIFESTS.some((f) => existsSync(join(here, f)))) return repo;
  return { ...repo, root: here, dir: join(here, '.verctrl'), path: (...p) => join(here, ...p) };
}

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

/** The exact bytes git prints: a file's content must not be decoded or trimmed. */
export async function gitBytes(cwd: string, args: string[]): Promise<Buffer> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer' });
  return stdout;
}

export async function loadConfig(repo: Repo): Promise<Config> {
  const p = repo.path('.verctrl', 'config.yaml');
  if (!existsSync(p)) throw new UsageError(`no .verctrl/config.yaml here. Run \`${CLI} init\` first.`);
  const raw = parse(await readFile(p, 'utf8')) as unknown;
  const r = Config.safeParse(raw);
  if (!r.success) {
    throw new UsageError(
      `.verctrl/config.yaml is invalid:\n${r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`,
    );
  }
  return r.data;
}

export async function loadRules(repo: Repo): Promise<RulesFile> {
  const p = repo.path('.verctrl', 'rules.yaml');
  if (!existsSync(p)) return { version: 1, rules: [] };
  const r = RulesFile.safeParse(parse(await readFile(p, 'utf8')) ?? { version: 1, rules: [] });
  if (!r.success) throw new UsageError(`.verctrl/rules.yaml is invalid: ${r.error.issues[0]?.message}`);
  return r.data;
}

export async function saveRules(repo: Repo, rules: RulesFile): Promise<void> {
  const header =
    '# Plain-English rules and their compiled verifiers. Edit text and severity freely; run `verctrl rules add` to recompile.\n';
  await writeFile(repo.path('.verctrl', 'rules.yaml'), header + stringify(rules, { lineWidth: 0 }));
}

export async function writeFileEnsured(p: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content);
}

export async function readJsonl<T>(p: string): Promise<T[]> {
  if (!existsSync(p)) return [];
  return (await readFile(p, 'utf8'))
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);
}

export async function writeJsonl(p: string, rows: unknown[]): Promise<void> {
  await writeFileEnsured(p, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}
