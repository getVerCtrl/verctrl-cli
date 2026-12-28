import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Connects the AI coding tools on this machine to the history: each one starts the recorder when a prompt is given
 * and when its work is done. Only files in the project are written, never a tool's settings for other projects.
 */
interface Tool {
  key: 'claude' | 'gemini' | 'antigravity' | 'codex' | 'cursor' | 'copilot';
  name: string;
  commands: string[];
  home: string[];
  file: string;
  /** What the person has to do before the tool runs it. */
  approve?: string;
}
export const TOOLS: Tool[] = [
  {
    key: 'claude',
    name: 'Claude Code',
    commands: ['claude'],
    home: ['.claude'],
    file: '.claude/settings.local.json',
  },
  {
    key: 'antigravity',
    name: 'Antigravity',
    commands: ['agy'],
    home: ['.gemini/antigravity-cli', '.gemini/antigravity'],
    file: '.agents/hooks.json',
  },
  {
    key: 'cursor',
    name: 'Cursor',
    commands: ['cursor', 'cursor-agent'],
    home: ['.cursor'],
    file: '.cursor/hooks.json',
  },
  {
    key: 'copilot',
    name: 'GitHub Copilot',
    commands: ['copilot'],
    home: ['.copilot'],
    file: '.github/hooks/verctrl.json',
  },
  {
    key: 'gemini',
    name: 'Gemini CLI',
    commands: ['gemini'],
    home: [],
    file: '.gemini/settings.json',
    approve: 'it may ask once whether to trust the new hook: say yes',
  },
  {
    key: 'codex',
    name: 'Codex',
    commands: ['codex'],
    home: [],
    file: '.codex/hooks.json',
    approve: 'open it here, type /hooks and approve the two verCtrl hooks',
  },
];
type Json = Record<string, unknown>;

const onPath = (cmd: string) =>
  (process.env.PATH ?? '')
    .split(delimiter)
    .some((d) => d && ['', '.cmd', '.exe'].some((e) => existsSync(join(d, cmd + e))));
export const installedTools = () =>
  TOOLS.filter((t) => t.commands.some(onPath) || t.home.some((h) => existsSync(join(homedir(), h))));

const RECORDER = '.verctrl/history/recorder.mjs';
const isOurs = (v: unknown) => JSON.stringify(v)?.includes(RECORDER) ?? false;

/** The recorder in the project is a copy, so it still works when verctrl was started with npx. */
export function copyRecorder(root: string): void {
  const from = join(dirname(fileURLToPath(import.meta.url)), 'recorder.js');
  const to = join(root, RECORDER);
  if (existsSync(to) && readFileSync(to, 'utf8') === readFileSync(from, 'utf8')) return;
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

function entries(t: Tool, root: string): Json {
  const quoted = JSON.stringify(join(root, RECORDER).replaceAll('\\', '/'));
  const command = `node ${quoted} ${t.key}`;
  const one = (timeout: number) => ({ type: 'command', command, timeout });
  const group = (timeout: number, extra: Json = {}) => [{ ...extra, hooks: [one(timeout)] }];
  if (t.key === 'claude')
    return {
      UserPromptSubmit: group(30),
      Stop: group(60),
      StopFailure: group(60),
      Interrupt: group(30),
      SessionEnd: group(30),
    };
  if (t.key === 'cursor')
    return { beforeSubmitPrompt: [{ command, timeout: 30 }], stop: [{ command, timeout: 60 }] };
  if (t.key === 'copilot') {
    const c = (timeoutSec: number) => [{ type: 'command', bash: command, powershell: command, timeoutSec }];
    return { UserPromptSubmit: c(30), Stop: c(60) };
  }
  if (t.key === 'codex') return { UserPromptSubmit: group(30), Stop: group(60) };
  if (t.key === 'gemini') {
    const g = (ms: number) => [{ matcher: '*', hooks: [{ name: 'verctrl', ...one(ms) }] }];
    return { BeforeAgent: g(30_000), AfterAgent: g(60_000) };
  }
  return { PreInvocation: [one(30)], Stop: [one(30)] };
}

const readJson = (p: string): Json | null => {
  if (!existsSync(p)) return {};
  const text = readFileSync(p, 'utf8');
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
};

function without(t: Tool, cfg: Json): Json {
  if (t.key === 'antigravity') {
    const { verctrl: _ours, ...rest } = cfg;
    return rest;
  }
  const hooks: Json = {};
  for (const [event, list] of Object.entries((cfg.hooks as Json) ?? {})) {
    const kept = Array.isArray(list) ? list.filter((g) => !isOurs(g)) : list;
    if (!Array.isArray(kept) || kept.length) hooks[event] = kept;
  }
  const { hooks: _hooks, ...rest } = cfg;
  if (Object.keys(hooks).length) return { ...rest, hooks };
  // Nothing but the version number we wrote ourselves is left.
  return (t.key === 'cursor' || t.key === 'copilot') && Object.keys(rest).join() === 'version' ? {} : rest;
}

export function connect(root: string, t: Tool): 'connected' | 'unreadable' {
  const p = join(root, t.file);
  const cfg = readJson(p);
  if (!cfg) return 'unreadable';
  const base = without(t, cfg);
  let next: Json;
  if (t.key === 'antigravity') next = { ...base, verctrl: entries(t, root) };
  else {
    const hooks = { ...((base.hooks as Json) ?? {}) };
    for (const [event, list] of Object.entries(entries(t, root)))
      hooks[event] = [...((hooks[event] as unknown[]) ?? []), ...(list as unknown[])];
    next = { ...(t.key === 'cursor' || t.key === 'copilot' ? { version: 1 } : {}), ...base, hooks };
  }
  if (JSON.stringify(next) !== JSON.stringify(cfg)) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `${JSON.stringify(next, null, 2)}\n`);
  }
  return 'connected';
}

/** Removes folders that hold nothing any more. One with anything in it stays. */
function dropEmpty(root: string, folder: string) {
  for (let d = folder; d !== '.'; d = dirname(d))
    try {
      rmdirSync(join(root, d));
    } catch {
      return;
    }
}

/** Takes the connection out again and leaves the rest of the file as it was. */
export function disconnect(root: string): string[] {
  const out: string[] = [];
  for (const t of TOOLS) {
    const p = join(root, t.file);
    if (!isConnected(root, t)) continue;
    const next = without(t, readJson(p) ?? {});
    if (Object.keys(next).length) writeFileSync(p, `${JSON.stringify(next, null, 2)}\n`);
    else {
      rmSync(p);
      dropEmpty(root, dirname(t.file));
    }
    out.push(t.name);
  }
  return out;
}

export function isConnected(root: string, t: Tool): boolean {
  const cfg = readJson(join(root, t.file));
  return !!cfg && isOurs(cfg);
}

const PRIVATE = '# verCtrl, on this machine only';
function privateList(root: string) {
  const git = (...a: string[]) => {
    const r = spawnSync('git', a, { cwd: root, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const at = git('rev-parse', '--git-path', 'info/exclude');
  if (git('rev-parse', '--show-toplevel') === null || !at) return null;
  const file = join(root, relative(root, at.startsWith('/') || /^[A-Za-z]:/.test(at) ? at : join(root, at)));
  return { file, prefix: git('rev-parse', '--show-prefix') ?? '', git };
}

/** Takes the lines of `keepPrivate` out again. Another folder of the same repository keeps its own. */
export function forgetPrivate(root: string): void {
  const list = privateList(root);
  if (!list || !existsSync(list.file)) return;
  const had = readFileSync(list.file, 'utf8');
  if (!had.includes(PRIVATE)) return;
  const ours = ['.verctrl/history/', ...TOOLS.map((t) => t.file)].map((f) => `/${list.prefix}${f}`);
  const kept = had.split('\n').filter((l) => !ours.includes(l));
  // A heading with nothing of ours under it goes too.
  const next = kept.filter((l, i) => l !== PRIVATE || (kept[i + 1] ?? '').startsWith('/')).join('\n');
  if (next !== had) writeFileSync(list.file, next);
}

/**
 * These files name a path on this machine, so they stay out of the project's git. Its .gitignore is not touched: git
 * has a private list for this. Returns the ones the team already shares.
 */
export function keepPrivate(root: string): string[] {
  const list = privateList(root);
  if (!list) return [];
  const { file, prefix, git } = list;
  const want = ['.verctrl/history/', ...TOOLS.filter((t) => isConnected(root, t)).map((t) => t.file)];
  const shared = want.filter((f) => !f.endsWith('/') && git('ls-files', '--error-unmatch', f) !== null);
  const had = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const missing = want.map((f) => `/${prefix}${f}`).filter((l) => !had.split('\n').includes(l));
  if (missing.length) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${had}${had && !had.endsWith('\n') ? '\n' : ''}${PRIVATE}\n${missing.join('\n')}\n`);
  }
  return shared;
}
