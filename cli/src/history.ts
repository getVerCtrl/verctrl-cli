import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { devNull, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Commit, commits } from './commits.js';

/**
 * The history of a project: every change to its files, who made it (you, or an AI tool with its model), and the prompt
 * that led to it. Kept in a git store of its own under .verctrl/history, so the project's own git is never touched.
 * Uses nothing but Node and git: the recorder that AI tools start on every prompt is built from it.
 */
export interface FileChange {
  path: string;
  status: 'A' | 'M' | 'D';
  /** Null for a binary file. */
  added: number | null;
  removed: number | null;
  /** Known from a commit that also holds the work of an earlier prompt on this file: not a change of its own. */
  again?: true;
}
export interface Change {
  id: string;
  /** When it was finished, and when its prompt was given. */
  at: string;
  started?: string;
  kind: 'start' | 'ai' | 'you' | 'imported';
  tool?: string;
  model?: string;
  session?: string;
  prompt?: string;
  /** What the AI said when it was done. */
  said?: string;
  /** More work on a prompt that already has a change. */
  continued?: boolean;
  /** Other AI tools that were working at the same moment: some of this may be theirs. */
  also?: string[];
  note?: string;
  files: FileChange[];
  /** Files in the project (first snapshot only). */
  total?: number;
  /** Commits of the project's own git that came with this change. */
  commits?: string[];
  /** Commits other people or AI tools made elsewhere, brought in with git pull. */
  pulled?: Commit[];
  /** The subject and author of a commit made before the history began. */
  title?: string;
  by?: string;
}
interface Turn {
  tool: string;
  session: string;
  prompt: string;
  at: string;
  model?: string;
  continued?: boolean;
}
interface State {
  open: Record<string, Turn>;
  last: Record<string, Turn>;
  /** The project's own commit at the last snapshot. */
  head?: string;
}

export class HistoryError extends Error {}

const MAX_FILE = 5 * 1024 * 1024;
const MAX_FILES = 50_000;
/** A prompt still open after this long belongs to a tool that was killed. */
const STALE_TURN = 6 * 3600_000;

/** Never kept, whatever .gitignore says. */
const PRIVATE =
  /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]*)?|\.npmrc|\.netrc|\.pypirc|credentials(\.json)?|service-account[^/]*\.json|id_(rsa|dsa|ecdsa|ed25519)[^/]*|[^/]*\.(pem|key|p12|pfx|jks|keystore))$/i;
// The last ones hold the connection to the recorder: going back in time must not cut it.
const EXCLUDE = `.verctrl/
.git
node_modules/
.pnpm-store/
.venv/
venv/
__pycache__/
.next/
.nuxt/
.turbo/
.cache/
.gradle/
.terraform/
.DS_Store
.claude/settings.local.json
.agents/hooks.json
.codex/hooks.json
.cursor/hooks.json
.gemini/settings.json
.github/hooks/verctrl.json
`;
const EXCLUDE_NO_GIT = 'dist/\nbuild/\nout/\ntarget/\ncoverage/\n';

const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[private key]'],
  [
    /\b(sk-[\w-]{16,}|[srpw]k_(live|test)_\w{10,}|whsec_\w{10,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[a-z]-[\w-]{10,}|npm_\w{20,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}|gsk_\w{20,}|hf_\w{20,}|glpat-[\w-]{16,})/g,
    '[secret]',
  ],
  [/\b(Bearer\s+)[\w.~+/-]{16,}=*/gi, '$1[secret]'],
  [
    /\b([\w-]*(?:api[_-]?key|secret|token|passw(?:or)?d)[\w-]*["']?\s*[=:]\s*["']?)(?!\[secret\])[^\s"',;]{6,}/gi,
    '$1[secret]',
  ],
  [/(\b[a-z][a-z+]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, '$1[secret]@'],
];
/** Keys and passwords pasted in a prompt are not kept. */
export const maskSecrets = (s: string) => SECRETS.reduce((t, [re, to]) => t.replace(re, to), s);

const cleanEnv = () => {
  // A tool may start us from inside a git hook, with variables that point at the project's own git.
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  return env;
};

export class History {
  readonly dir: string;
  private readonly store: string;
  constructor(readonly root: string) {
    this.dir = join(root, '.verctrl', 'history');
    this.store = join(this.dir, 'store');
  }

  get exists() {
    return existsSync(join(this.store, 'HEAD'));
  }

  private env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      ...cleanEnv(),
      GIT_DIR: this.store,
      GIT_WORK_TREE: this.root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
      GIT_AUTHOR_NAME: 'verCtrl',
      GIT_AUTHOR_EMAIL: 'history@localhost',
      GIT_COMMITTER_NAME: 'verCtrl',
      GIT_COMMITTER_EMAIL: 'history@localhost',
      ...extra,
    };
  }
  private run(args: string[], input?: string | Buffer, extra: Record<string, string> = {}): Buffer {
    const r = spawnSync('git', args, {
      cwd: this.root,
      ...(input !== undefined ? { input } : {}),
      maxBuffer: 1024 * 1024 * 1024,
      env: this.env(extra),
    });
    if (r.error) throw new HistoryError(`git could not be started: ${r.error.message}`);
    if (r.status !== 0) throw new HistoryError(r.stderr.toString().trim() || `git ${args[0]} failed`);
    return r.stdout;
  }
  private text(args: string[], input?: string | Buffer, extra?: Record<string, string>) {
    return this.run(args, input, extra).toString().trim();
  }

  /** One writer at a time: two AI tools may finish at the same moment. */
  private locked<T>(fn: () => T): T {
    const lock = join(this.dir, 'lock');
    const until = Date.now() + 20_000;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
        if (age > 120_000)
          try {
            rmdirSync(lock);
          } catch {}
        else if (Date.now() > until) throw new HistoryError('the history is busy; try again in a moment');
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
      }
    }
    try {
      return fn();
    } finally {
      try {
        rmdirSync(lock);
      } catch {}
    }
  }

  private state(): State {
    try {
      const s = JSON.parse(readFileSync(join(this.dir, 'state.json'), 'utf8')) as State;
      for (const [k, t] of Object.entries(s.open))
        if (Date.now() - Date.parse(t.at) > STALE_TURN) delete s.open[k];
      return s;
    } catch {
      return { open: {}, last: {} };
    }
  }
  private saveState(s: State) {
    const last = Object.entries(s.last)
      .sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at))
      .slice(0, 20);
    writeFileSync(
      join(this.dir, 'state.json'),
      JSON.stringify({ open: s.open, last: Object.fromEntries(last), ...(s.head ? { head: s.head } : {}) }),
    );
  }

  private head(): string | null {
    try {
      return this.text(['rev-parse', '--verify', '-q', 'refs/heads/main']);
    } catch {
      return null;
    }
  }

  /** The files as they are now, as a tree. Unchanged files are not read again. */
  private snapshot(): string {
    const listed = new Set(
      this.run(['ls-files', '-z', '-o', '-m', '-d', '--exclude-standard'])
        .toString()
        .split('\0')
        // A folder with a git of its own is another project.
        .filter((p) => p && !p.endsWith('/') && !PRIVATE.test(p)),
    );
    if (listed.size && existsSync(this.root))
      for (const p of this.ignoredByProject([...listed])) listed.delete(p);
    if (listed.size > MAX_FILES)
      throw new HistoryError(
        `${listed.size} files to keep, which is too many. Add generated folders to .gitignore, or run this in the project's own folder`,
      );
    const keep = [...listed].filter((p) => {
      const s = lstatSync(join(this.root, p), { throwIfNoEntry: false });
      return !s || ((s.isFile() || s.isSymbolicLink()) && s.size <= MAX_FILE);
    });
    if (keep.length)
      this.run(['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], `${keep.join('\0')}\0`);
    return this.text(['write-tree']);
  }

  /** Files the project's own git ignores for a reason this store cannot see: a .gitignore higher up, or a personal one. */
  private ignoredByProject(paths: string[]): string[] {
    const r = spawnSync('git', ['check-ignore', '-z', '--stdin'], {
      cwd: this.root,
      input: `${paths.join('\0')}\0`,
      maxBuffer: 256 * 1024 * 1024,
      env: cleanEnv(),
    });
    return r.status === 0 ? r.stdout.toString().split('\0').filter(Boolean) : [];
  }

  private filesBetween(a: string, b: string): FileChange[] {
    const names = this.run(['diff-tree', '-r', '-z', '--no-renames', '--name-status', a, b])
      .toString()
      .split('\0');
    const status = new Map<string, FileChange['status']>();
    for (let i = 0; i + 1 < names.length; i += 2)
      status.set(
        names[i + 1] as string,
        (names[i] === 'A' || names[i] === 'D' ? names[i] : 'M') as 'A' | 'D' | 'M',
      );
    return this.run(['diff-tree', '-r', '-z', '--no-renames', '--numstat', a, b])
      .toString()
      .split('\0')
      .filter(Boolean)
      .map((row) => {
        const [add = '', del = '', ...rest] = row.split('\t');
        const path = rest.join('\t');
        return {
          path,
          status: status.get(path) ?? 'M',
          added: add === '-' ? null : Number(add),
          removed: del === '-' ? null : Number(del),
        };
      });
  }

  private write(tree: string, parent: string | null, change: Omit<Change, 'id'>): string {
    const title = change.kind === 'you' ? 'you' : (change.prompt ?? change.kind).split('\n')[0]?.slice(0, 72);
    const id = this.text(
      ['commit-tree', tree, ...(parent ? ['-p', parent] : [])],
      `${title || 'change'}\n\n${JSON.stringify(change)}\n`,
      { GIT_AUTHOR_DATE: change.at, GIT_COMMITTER_DATE: change.at },
    );
    this.run(['update-ref', 'refs/heads/main', id, ...(parent ? [parent] : [])]);
    return id;
  }

  private own(...args: string[]): string | undefined {
    const r = spawnSync('git', args, { cwd: this.root, encoding: 'utf8', env: cleanEnv() });
    return r.status === 0 ? r.stdout.trim() || undefined : undefined;
  }

  /** What the project's own git got since the last snapshot, and which of it was made elsewhere. */
  private arrived(s: State): Pick<Change, 'commits' | 'pulled'> {
    const now = this.own('rev-parse', '-q', '--verify', 'HEAD');
    const before = s.head;
    if (now) s.head = now;
    // Going to an older commit or another branch brings nothing new.
    if (!now || !before || now === before || this.own('merge-base', before, now) !== before) return {};
    const list = commits(this.root, ['-n', '200', `${before}..${now}`]);
    const me = this.own('config', 'user.email');
    const pulled = list.filter((c) => c.email !== me);
    return {
      ...(list.length ? { commits: list.map((c) => c.sha) } : {}),
      ...(pulled.length ? { pulled } : {}),
    };
  }

  /** Records what is different from the last snapshot. Nothing is written when nothing is, unless `always`. */
  private record(s: State, change: Omit<Change, 'id' | 'files' | 'at'>, always = false): string | null {
    const arrived = this.arrived(s);
    const parent = this.head();
    const tree = this.snapshot();
    const at = new Date().toISOString();
    if (!parent) {
      const total = this.run(['ls-files', '-z']).toString().split('\0').filter(Boolean).length;
      return this.write(tree, null, { kind: 'start', at, files: [], total });
    }
    const before = this.text(['rev-parse', `${parent}^{tree}`]);
    if (before === tree && !always) return null;
    return this.write(tree, parent, {
      ...change,
      ...arrived,
      at,
      files: before === tree ? [] : this.filesBetween(before, tree),
    });
  }

  /** Starts the history with the files as they are. Safe to run again. */
  create(): { created: boolean } {
    if (resolve(this.root) === resolve(homedir()) || resolve(this.root, '..') === resolve(this.root))
      throw new HistoryError('this is not a project folder: go to the folder of your project first');
    const created = !this.exists;
    mkdirSync(this.dir, { recursive: true });
    if (created) this.run(['init', '-q', '-b', 'main']);
    const own =
      spawnSync('git', ['rev-parse', '--git-dir'], { cwd: this.root, env: cleanEnv() }).status === 0;
    mkdirSync(join(this.store, 'info'), { recursive: true });
    writeFileSync(join(this.store, 'info', 'exclude'), EXCLUDE + (own ? '' : EXCLUDE_NO_GIT));
    // Every file is kept byte for byte.
    writeFileSync(join(this.store, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n');
    this.locked(() => {
      const s = this.state();
      if (!this.head()) this.record(s, { kind: 'start' });
      else if (!s.head) this.arrived(s);
      this.saveState(s);
    });
    return { created };
  }

  /** An AI tool was given a prompt. What changed since the last snapshot was not its work. */
  begin(turn: Omit<Turn, 'at' | 'continued'> & { human?: boolean }): void {
    this.locked(() => {
      const s = this.state();
      const { human = true, ...t } = turn;
      const own = s.open[t.session];
      // Two hook files can both announce one prompt: Cursor and VS Code also read the one of Claude Code.
      if (own && own.prompt === maskSecrets(t.prompt) && Date.now() - Date.parse(own.at) < 15_000) return;
      if (own) this.close(s, own, {});
      else {
        const other = Object.values(s.open)[0];
        if (other) this.record(s, this.of(other));
        else this.record(s, { kind: 'you' });
      }
      const before = s.last[t.session];
      // A message the tool wrote to itself (a background job is done) goes on with the last prompt.
      const next: Turn =
        !human && before
          ? { ...before, at: new Date().toISOString(), continued: true }
          : { ...t, prompt: maskSecrets(t.prompt), at: new Date().toISOString() };
      s.open[t.session] = next;
      this.saveState(s);
    });
  }

  private of(t: Turn): Omit<Change, 'id' | 'files' | 'at'> {
    return {
      kind: 'ai',
      tool: t.tool,
      ...(t.model ? { model: t.model } : {}),
      session: t.session,
      started: t.at,
      prompt: t.prompt,
      ...(t.continued ? { continued: true } : {}),
    };
  }

  private close(s: State, t: Turn, done: { model?: string; said?: string }): string | null {
    const also = Object.values(s.open)
      .filter((x) => x.session !== t.session)
      .map((x) => x.tool);
    const turn = { ...t, ...(done.model ? { model: done.model } : {}) };
    const id = this.record(
      s,
      {
        ...this.of(turn),
        ...(done.said ? { said: maskSecrets(done.said).slice(0, 4000) } : {}),
        ...(also.length ? { also } : {}),
      },
      !t.continued,
    );
    delete s.open[t.session];
    s.last[t.session] = turn;
    return id;
  }

  /** The AI tool finished. */
  end(session: string, done: { model?: string; said?: string }): string | null {
    return this.locked(() => {
      const s = this.state();
      const t = s.open[session];
      if (!t) return null;
      const id = this.close(s, t, done);
      this.saveState(s);
      return id;
    });
  }

  isOpen(session: string): Turn | undefined {
    return this.state().open[session];
  }

  /** Records your own edits. While an AI tool is working, nothing is recorded: the change may be its. */
  sync(note?: string): { working: string[]; id: string | null } {
    return this.locked(() => {
      const s = this.state();
      const open = Object.values(s.open);
      if (open.length) return { working: open.map((t) => t.tool), id: null };
      const id = this.record(s, { kind: 'you', ...(note ? { note } : {}) });
      this.saveState(s);
      return { working: [], id };
    });
  }

  /** Every recorded change, newest first. */
  changes(file?: string): Change[] {
    if (!this.head()) return [];
    return this.text(['log', '--format=%H%x1f%b%x1e', 'refs/heads/main', ...(file ? ['--', file] : [])])
      .split('\x1e')
      .map((row) => row.trim())
      .filter(Boolean)
      .map((row) => {
        const [id = '', body = ''] = row.split('\x1f');
        return { ...(JSON.parse(body) as Omit<Change, 'id'>), id };
      });
  }

  /** Changes made before the history began, read from the AI tools' own saved sessions. */
  imported(): Change[] {
    try {
      return readFileSync(join(this.dir, 'imported.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Change);
    } catch {
      return [];
    }
  }
  saveImported(list: Change[]) {
    writeFileSync(join(this.dir, 'imported.jsonl'), list.map((c) => `${JSON.stringify(c)}\n`).join(''));
  }

  /** Where the snapshots are, to read them with git from the project's folder. */
  get reading(): { ref: string; env: NodeJS.ProcessEnv } {
    return { ref: 'refs/heads/main', env: this.env() };
  }

  /** Lets a search read the lines of every change after the first snapshot. */
  linesWith<T>(read: (cwd: string, where: string[], env: NodeJS.ProcessEnv) => T): T {
    return read(this.root, ['--min-parents=1', 'refs/heads/main'], this.env());
  }

  /** The change with this id, or the start of it. */
  find(id: string): Change | null {
    const all = [...this.changes(), ...this.imported()].filter((c) => c.id.startsWith(id.toLowerCase()));
    if (all.length > 1) throw new HistoryError(`${all.length} changes start with "${id}": give more of it`);
    return all[0] ?? null;
  }

  patch(id: string, file?: string): string {
    return this.run(['show', '--format=', '--no-renames', id, ...(file ? ['--', file] : [])]).toString();
  }

  private apply(patch: Buffer, reverse: boolean) {
    const flags = ['--whitespace=nowarn', '--binary', ...(reverse ? ['-R'] : [])];
    this.run(['apply', '--check', ...flags], patch);
    this.run(['apply', ...flags], patch);
  }

  /** Takes one change back and keeps everything after it. */
  undo(id: string): string | null {
    const patch = this.run(['diff-tree', '-p', '--binary', '--no-renames', '--full-index', `${id}^`, id]);
    if (patch.length) this.apply(patch, true);
    return this.sync(`undid ${id.slice(0, 7)}`).id;
  }

  /** Puts every file (or one) back as it was right after a change. Files that are never kept stay as they are. */
  restore(id: string, file?: string): string | null {
    const patch = this.run([
      'diff-tree',
      '-p',
      '--binary',
      '--no-renames',
      '--full-index',
      'refs/heads/main',
      id,
      ...(file ? ['--', file] : []),
    ]);
    if (patch.length) this.apply(patch, false);
    return this.sync(`went back to ${id.slice(0, 7)}`).id;
  }

  /** The change that wrote each line, in order. Null: not recorded yet. */
  blame(
    file: string,
    from?: number,
    to?: number,
  ): { line: number; text: string; id: string | null; was: number }[] {
    const out: { line: number; text: string; id: string | null; was: number }[] = [];
    let at = { id: '', was: 0, line: 0 };
    const range = from ? ['-L', `${from},${to ?? from}`] : [];
    for (const l of this.run(['blame', '--porcelain', ...range, '--', file])
      .toString()
      .split('\n')) {
      const m = /^([0-9a-f]{40}) (\d+) (\d+)/.exec(l);
      if (m) at = { id: m[1] as string, was: Number(m[2]), line: Number(m[3]) };
      else if (l.startsWith('\t'))
        out.push({ line: at.line, text: l.slice(1), id: /^0+$/.test(at.id) ? null : at.id, was: at.was });
    }
    return out;
  }

  /** Keeps the store small. Git decides whether there is anything to do. */
  tidy() {
    try {
      this.run(['gc', '--auto', '-q']);
    } catch {}
  }

  complain(e: unknown) {
    try {
      appendFileSync(
        join(this.dir, 'errors.log'),
        `${new Date().toISOString()} ${(e as Error)?.message ?? e}\n`,
      );
    } catch {}
  }
}

/** The model named last in a session file: the tools write it next to every answer. */
export function lastModel(path: unknown): string | undefined {
  return [...(tail(path) ?? '').matchAll(/"model"\s*:\s*"([^"<\\]{2,80})"/g)].at(-1)?.[1];
}

/** The last thing Antigravity said since a prompt was given, from the session file it writes. */
export function lastAnswer(path: unknown, since: string): string | undefined {
  let said: string | undefined;
  for (const l of (tail(path) ?? '').split('\n')) {
    if (!l.includes('"PLANNER_RESPONSE"')) continue;
    try {
      const d = JSON.parse(l) as { type?: string; content?: string; created_at?: string };
      // Its clock has whole seconds.
      if (
        d.type === 'PLANNER_RESPONSE' &&
        d.content?.trim() &&
        Date.parse(d.created_at ?? '') >= Date.parse(since) - 1000
      )
        said = d.content;
    } catch {
      // The first line of the part that was read can be cut off.
    }
  }
  return said;
}

/** The end of a file: session files grow to many megabytes. */
function tail(path: unknown): string | undefined {
  if (typeof path !== 'string' || !existsSync(path)) return undefined;
  const size = statSync(path).size;
  const n = Math.min(size, 512 * 1024);
  const buf = Buffer.alloc(n);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, n, size - n);
  } finally {
    closeSync(fd);
  }
  return buf.toString();
}
