import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { commits } from '../commits.js';
import type { Ctx } from '../context.js';
import { around, type Hit, moment, search, wordsOf } from '../find.js';
import { type Change, type FileChange, History, HistoryError } from '../history.js';
import { CLI } from '../name.js';
import { pastChanges } from '../past.js';
import { type Repo, UsageError } from '../repo.js';
import {
  connect,
  copyRecorder,
  disconnect,
  installedTools,
  isConnected,
  keepPrivate,
  TOOLS,
} from '../tools.js';

export const usage = <T>(fn: () => T): T => {
  try {
    return fn();
  } catch (e) {
    throw e instanceof HistoryError ? new UsageError(e.message) : e;
  }
};
export const open = (repo: Repo): History => {
  const h = new History(repo.root);
  if (!h.exists) throw new UsageError(`no history here yet. Start it with: ${CLI} init`);
  copyRecorder(repo.root);
  return h;
};
export const day = (iso: string) => {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};
export const short = (id: string) => id.slice(0, 7);
export const oneLine = (s: string, n = 100) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const sum = (files: FileChange[], k: 'added' | 'removed') => files.reduce((n, f) => n + (f[k] ?? 0), 0);
const who = (c: Change) => {
  if (c.pulled && c.kind === 'you')
    return `pulled from git: ${[...new Set(c.pulled.map((p) => p.tool ?? p.author))].join(', ')}`;
  return c.kind === 'you' ? 'you' : [c.tool, c.model].filter(Boolean).join(' · ') || c.by || 'git';
};

/** The first line of the answer, where the prompt does not say what came of it: "yes", or a question. */
export function gist(c: Change): string | null {
  if (!c.prompt || !c.said || (c.files.length && c.prompt.trim().split(/\s+/).length > 4)) return null;
  const line = c.said
    .split('\n')
    .map((l) => l.replace(/^[\s#>*-]+|\*\*|`/g, '').trim())
    .find((l) => /[\p{L}]{2}.*\s/u.test(l));
  return line ? oneLine(line) : null;
}

function fileLine(ctx: Ctx, f: FileChange): string {
  const what = f.status === 'A' ? 'new' : f.status === 'D' ? 'deleted' : '';
  const n = f.added === null ? '' : `${ctx.c.better(`+${f.added}`)} ${ctx.c.worse(`-${f.removed}`)}`;
  return `${f.path}  ${[what, n].filter(Boolean).join('  ')}`;
}

/** Sets up the history: the first snapshot, past sessions, and the AI tools on this machine. */
export async function startHistory(repo: Repo, ctx: Ctx, opts: { connect?: boolean } = {}) {
  const h = new History(repo.root);
  const { created } = usage(() => h.create());
  copyRecorder(repo.root);
  const began = h.changes().at(-1) as Change;
  const past = await pastChanges(repo.root, Date.parse(began.at)).catch(() => [] as Change[]);
  if (past.length) h.saveImported(past);
  const tools = opts.connect === false ? [] : installedTools();
  const state = tools.map((t) => ({ t, ok: connect(repo.root, t) === 'connected' }));
  const shared = keepPrivate(repo.root);
  const on = state.filter((s) => s.ok).map((s) => s.t);

  ctx.log(
    ctx.c.bold(created ? 'verCtrl is recording this project' : 'verCtrl was already recording this project'),
  );
  if (created) ctx.log(`  starting point  ${plural(began.total ?? 0, 'file')}, kept as they are now`);
  const prompts = past.filter((c) => c.prompt);
  const old = past.filter((c) => c.title !== undefined);
  if (prompts.length)
    ctx.log(
      `  imported        ${plural(prompts.length, 'earlier prompt')} from ${[...new Set(prompts.map((c) => c.tool))].join(' and ')}`,
    );
  if (old.length) {
    const ai = old.filter((c) => c.tool);
    ctx.log(
      `  from git        ${plural(old.length, 'earlier commit')}${ai.length ? `, ${ai.length} signed by ${[...new Set(ai.map((c) => c.tool))].join(' and ')}` : ''}`,
    );
  }
  if (on.length) ctx.log(`  recording       ${on.map((t) => t.name).join(', ')}, and your own edits`);
  else if (opts.connect === false) ctx.log('  recording       your own edits');
  else
    ctx.log(
      '  recording       your own edits (no AI coding tool that it can connect to was found on this machine)',
    );
  for (const t of on) if (t.approve) ctx.log(ctx.c.dim(`  ${t.name}: ${t.approve}`));
  for (const s of state.filter((x) => !x.ok))
    ctx.log(
      ctx.c.worse(
        `  ${s.t.name} is not connected: ${s.t.file} is not plain JSON. Fix it and run ${CLI} init again`,
      ),
    );
  if (shared.length)
    ctx.log(
      ctx.c.worse(
        `  ${shared.join(', ')} is shared in git and now names a path on this machine: do not commit that change`,
      ),
    );
  ctx.log(
    ctx.c.dim(
      '  everything stays on this machine, in .verctrl/history. Passwords and keys in prompts are masked',
    ),
  );
  return {
    created,
    imported: prompts.length,
    commits: old.length,
    connected: on.map((t) => t.name),
    files: began.total ?? 0,
  };
}

export interface LogOptions {
  n?: number;
  /** Only what changed files. */
  changed?: boolean;
  tool?: string;
  model?: string;
  since?: string;
  until?: string;
}
/** Everything known, newest first, within the limits the person gave. */
export function known(h: History, path: string | undefined, opts: LogOptions): Change[] {
  const has = (v: string | undefined, want?: string) =>
    !want || !!v?.toLowerCase().includes(want.toLowerCase());
  const when = (v: string | undefined, end: boolean) => {
    if (v === undefined) return undefined;
    const t = moment(v, end);
    if (t === null)
      throw new UsageError(
        `"${v}" is not a date. Use 2026-12-27, today, yesterday, or how long ago: 5h, 3d, 2w`,
      );
    return t;
  };
  const since = when(opts.since, false) ?? Number.NEGATIVE_INFINITY;
  const until = when(opts.until, true) ?? Number.POSITIVE_INFINITY;
  return [
    ...h.changes(path),
    ...h
      .imported()
      .reverse()
      .filter((c) => !path || c.files.some((f) => f.path === path)),
  ].filter((c) => {
    const t = Date.parse(c.at);
    return has(c.tool, opts.tool) && has(c.model, opts.model) && t >= since && t <= until;
  });
}
const inside = (repo: Repo, cwd: string, file: string) => {
  const rel = relative(repo.root, resolve(cwd, file)).replaceAll('\\', '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel))
    throw new UsageError(`${file} is not a file in this project`);
  return rel;
};

export function historyLog(
  repo: Repo,
  ctx: Ctx,
  cwd: string,
  file: string | undefined,
  opts: LogOptions,
): void {
  const h = open(repo);
  const { working } = usage(() => h.sync());
  const path = file === undefined ? undefined : inside(repo, cwd, file);
  const all = known(h, path, opts);
  const quiet = all.filter((c) => !c.files.length && !c.commits?.length && c.kind !== 'start');
  const list = opts.changed ? all.filter((c) => !quiet.includes(c)) : all;
  const shown = list.slice(0, opts.n ?? 20);

  if (working.length) ctx.log(`${ctx.c.bold(`${[...new Set(working)].join(' and ')} is working now`)}\n`);
  for (const c of shown) {
    if (c.kind === 'start') {
      ctx.log(`${ctx.c.bold(short(c.id))}  ${day(c.at)}  recording began`);
      ctx.log(ctx.c.dim(`  ${plural(c.total ?? 0, 'file')} in the project`));
      ctx.log('');
      continue;
    }
    ctx.log(
      `${ctx.c.bold(short(c.id))}  ${day(c.at)}  ${who(c)}${c.kind === 'imported' ? ctx.c.dim('  (imported)') : ''}`,
    );
    if (c.prompt) ctx.log(`  "${oneLine(c.prompt)}"${c.continued ? ctx.c.dim(' (continued)') : ''}`);
    const did = gist(c);
    if (did) ctx.log(`  ${ctx.c.dim('answer:')} ${did}`);
    if (c.title) ctx.log(`  ${oneLine(c.title)}`);
    for (const p of c.pulled?.slice(0, 10) ?? [])
      ctx.log(`  ${oneLine(p.title)}${ctx.c.dim(`  ${p.tool ?? p.author}  git ${short(p.sha)}`)}`);
    if ((c.pulled?.length ?? 0) > 10)
      ctx.log(ctx.c.dim(`  and ${(c.pulled?.length ?? 0) - 10} more commits`));
    if (c.note) ctx.log(`  ${c.note}`);
    if (c.also)
      ctx.log(
        ctx.c.dim(`  ${c.also.join(' and ')} was working at the same time: some of this may be its work`),
      );
    if (c.files.length) {
      const names = c.files.slice(0, 3).map((f) => f.path);
      const more = c.files.length - names.length;
      const known = c.files.some((f) => f.added !== null);
      ctx.log(
        `  ${plural(c.files.length, 'file')}${known ? ` ${ctx.c.better(`+${sum(c.files, 'added')}`)} ${ctx.c.worse(`-${sum(c.files, 'removed')}`)}` : ''}  ${ctx.c.dim(names.join(', ') + (more ? ` and ${more} more` : ''))}`,
      );
    } else if (!c.commits?.length) ctx.log(ctx.c.dim('  changed no files'));
    if (c.commits?.length && !c.pulled && !c.title)
      ctx.log(
        ctx.c.dim(`  git ${c.commits.slice(0, 8).map(short).join(', ')}${c.commits.length > 8 ? '…' : ''}`),
      );
    ctx.log('');
  }
  if (!shown.length)
    ctx.log(
      path
        ? `nothing recorded for the file ${path}. To search for words: ${CLI} find ${file}`
        : 'nothing matches',
    );
  if (shown.length < list.length)
    ctx.log(ctx.c.dim(`${shown.length} of ${list.length}. More: ${CLI} log -n ${list.length}`));
  if (opts.changed && quiet.length)
    ctx.log(ctx.c.dim(`${plural(quiet.length, 'prompt')} that changed no files not shown`));
  else if (quiet.length > 4) ctx.log(ctx.c.dim(`only what changed files: ${CLI} log --changed`));
  if (shown.length)
    ctx.log(
      ctx.c.dim(
        `look for words: ${CLI} find <words>   one change: ${CLI} show <id>\nwhy a line is there: ${CLI} why <file>:<line>   take one back: ${CLI} undo <id>`,
      ),
    );
  ctx.result({ changes: shown, total: list.length, without_files: quiet.length, working });
}

const LABEL: Record<Hit['where'], string> = {
  prompt: 'prompt',
  answer: 'answer',
  commit: 'commit',
  note: 'note',
  file: 'file',
  line: 'line',
};
export function findChanges(
  repo: Repo,
  ctx: Ctx,
  args: string[],
  opts: LogOptions & { file?: string },
  cwd: string,
) {
  const words = wordsOf(args);
  if (!words.length) throw new UsageError(`say what to look for, for example: ${CLI} find "home page"`);
  const h = open(repo);
  const { working } = usage(() => h.sync());
  const path = opts.file === undefined ? undefined : inside(repo, cwd, opts.file);
  const { found, asked, linesSkipped } = search(h, known(h, path, opts), words);
  const shown = found.slice(0, opts.n ?? 20);
  const mark = (t: string) => {
    const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
    return t.replace(re, (m) => ctx.c.bold(m));
  };
  for (const [i, { change: c, hits: all }] of shown.entries()) {
    if (asked && i === asked) ctx.log(ctx.c.bold('Only in an answer, a file name or a changed line:\n'));
    const hits = path ? all.filter((x) => x.where !== 'line' || x.file === path) : all;
    ctx.log(
      `${ctx.c.bold(short(c.id))}  ${day(c.at)}  ${who(c)}${c.kind === 'imported' ? ctx.c.dim('  (imported)') : ''}`,
    );
    // The prompt is how a person knows the change, also when the words were found elsewhere.
    if (c.prompt && !hits.some((x) => x.where === 'prompt')) ctx.log(`  "${oneLine(c.prompt)}"`);
    for (const kind of ['prompt', 'answer', 'commit', 'note', 'file', 'line'] as const) {
      const some = hits.filter((x) => x.where === kind);
      for (const x of some.slice(0, kind === 'line' ? 3 : 2))
        ctx.log(
          `  ${ctx.c.dim(LABEL[kind].padEnd(6))}  ${x.file ? ctx.c.dim(`${x.file}  `) : ''}${x.sign ? `${x.sign} ` : ''}${mark(around(x.text, words))}`,
        );
      const more = some.length - (kind === 'line' ? 3 : 2);
      if (more > 0) ctx.log(ctx.c.dim(`          and ${plural(more, `more ${LABEL[kind]}`)}`));
    }
    ctx.log('');
  }
  if (!found.length)
    ctx.log(
      `nothing found with ${words.map((w) => `"${w}"`).join(' and ')}. Try fewer words, or see everything: ${CLI} log`,
    );
  if (linesSkipped)
    ctx.log(
      ctx.c.worse(
        'the changed lines could not all be searched: only prompts, answers, commits and file names were',
      ),
    );
  if (shown.length < found.length)
    ctx.log(ctx.c.dim(`${shown.length} of ${found.length}. More: add -n ${found.length}`));
  if (shown.length)
    ctx.log(ctx.c.dim(`all of one change: ${CLI} show ${short((shown[0] as { change: Change }).change.id)}`));
  ctx.result({
    words,
    total: found.length,
    asked,
    changes: shown.map(({ change, hits }) => ({ ...change, hits })),
    lines_searched: !linesSkipped,
    working,
  });
}

const mustFind = (h: History, id: string): Change => {
  if (!/^[0-9a-f]{4,40}$/i.test(id))
    throw new UsageError(`"${id}" is not the id of a change. See them with: ${CLI} log`);
  const c = usage(() => h.find(id));
  if (!c) throw new UsageError(`no change ${id}. See them with: ${CLI} log`);
  return c;
};

/** The lines of commits in the project's own git, oldest first. */
function gitPatch(repo: Repo, shas: string[]): string {
  const r = spawnSync('git', ['show', '--format=', '--no-renames', '--relative', ...[...shas].reverse()], {
    cwd: repo.root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return r.status === 0 ? r.stdout : '';
}

export function showChange(repo: Repo, ctx: Ctx, id: string, opts: { diff?: boolean }): void {
  const h = open(repo);
  const c = mustFind(h, id);
  ctx.log(`${ctx.c.bold(short(c.id))}  ${day(c.at)}  ${c.kind === 'start' ? 'recording began' : who(c)}`);
  if (c.prompt) {
    ctx.log(`\n${ctx.c.bold(c.continued ? 'prompt (continued)' : 'prompt')}`);
    for (const l of c.prompt.split('\n')) ctx.log(`  ${l}`);
  }
  if (c.said) {
    ctx.log(`\n${ctx.c.bold('what it said when it was done')}`);
    for (const l of c.said.split('\n')) ctx.log(`  ${l}`);
  }
  if (c.title) ctx.log(`  ${c.title}${c.tool && c.by ? ctx.c.dim(`  committed by ${c.by}`) : ''}`);
  if (c.note) ctx.log(`  ${c.note}`);
  if (c.files.length) {
    ctx.log(`\n${ctx.c.bold(plural(c.files.length, 'file'))}`);
    for (const f of c.files) ctx.log(`  ${fileLine(ctx, f)}`);
  }
  if (c.commits?.length) {
    ctx.log(`\n${ctx.c.bold('commits')}`);
    for (const s of c.commits) {
      const r = spawnSync('git', ['log', '-1', '--format=%h  %s', s], { cwd: repo.root, encoding: 'utf8' });
      ctx.log(`  ${r.status === 0 ? r.stdout.trim() : short(s)}`);
    }
  }
  if (c.kind === 'imported' && c.prompt)
    ctx.log(
      ctx.c.dim(`\nImported from ${c.tool}'s saved session, which can miss files changed by shell commands.`),
    );
  let patch = '';
  const recorded = c.kind === 'ai' || c.kind === 'you';
  if (opts.diff !== false && c.files.length && (recorded || c.commits?.length)) {
    patch = recorded ? h.patch(c.id) : gitPatch(repo, c.commits as string[]);
    ctx.log('');
    const lines = patch.trimEnd().split('\n');
    for (const l of lines.slice(0, 400))
      ctx.log(/^\+(?!\+\+)/.test(l) ? ctx.c.better(l) : /^-(?!--)/.test(l) ? ctx.c.worse(l) : l);
    if (lines.length > 400)
      ctx.log(ctx.c.dim(`… ${lines.length - 400} more lines. All of it: ${CLI} --json show ${short(c.id)}`));
  }
  ctx.result({ ...c, ...(patch ? { patch } : {}) });
}

/** For lines older than the history: the project's own git knows the commit, and an imported prompt may have made it. */
function fromGit(
  repo: Repo,
  h: History,
  file: string,
  text: string,
  was: number,
): { commit: string; change?: Change } | null {
  const r = spawnSync('git', ['blame', '--porcelain', '-L', `${was},${was}`, '--', file], {
    cwd: repo.root,
    encoding: 'utf8',
  });
  if (r.status !== 0) return null;
  const sha = r.stdout.slice(0, 40);
  if (/^0+$/.test(sha) || !r.stdout.includes(`\n\t${text}`)) return null;
  const change = [...h.imported(), ...h.changes().filter((c) => c.kind === 'ai')].find((c) =>
    c.commits?.includes(sha),
  );
  if (change) return { commit: sha, change };
  const [one] = commits(repo.root, ['-n', '1', sha]);
  if (!one) return { commit: sha };
  const { tool, model, title, author, at } = one;
  return {
    commit: sha,
    change: {
      id: sha,
      kind: 'imported',
      at,
      title,
      by: author,
      files: [],
      ...(tool ? { tool } : {}),
      ...(model ? { model } : {}),
    },
  };
}

export function why(repo: Repo, ctx: Ctx, cwd: string, target: string): void {
  const m = /^(.+?)(?::(\d+)(?:-(\d+))?)?$/.exec(target);
  const file = inside(repo, cwd, m?.[1] ?? target);
  const h = open(repo);
  if (!m?.[2]) {
    historyLog(repo, ctx, repo.root, file, {});
    return;
  }
  if (!existsSync(repo.path(file)))
    throw new UsageError(`${file} is not there any more. Its history: ${CLI} log ${file}`);
  const { working } = usage(() => h.sync());
  const lines = usage(() => h.blame(file, Number(m[2]), m[3] ? Number(m[3]) : undefined));
  const byId = new Map(h.changes().map((c) => [c.id, c]));
  const out = lines.map((l) => {
    const c = l.id ? byId.get(l.id) : undefined;
    const old = c?.kind === 'start' || c?.pulled ? fromGit(repo, h, file, l.text, l.line) : null;
    return { line: l.line, text: l.text, change: old?.change ?? c ?? null, commit: old?.commit };
  });
  let last: string | null = null;
  for (const l of out) {
    const c = l.change;
    const key = `${c?.id}${l.commit ?? ''}`;
    if (key !== last) {
      if (last !== null) ctx.log('');
      if (!c)
        ctx.log(
          ctx.c.bold(
            working.length ? `not recorded yet: ${working.join(' and ')} is working now` : 'not recorded yet',
          ),
        );
      else if (c.kind === 'start')
        ctx.log(
          `${ctx.c.bold('older than the history')}  ${l.commit ? `git ${short(l.commit)}: see git show ${short(l.commit)}` : `it was there on ${day(c.at)}`}`,
        );
      else {
        ctx.log(
          `${ctx.c.bold(short(c.id))}  ${day(c.at)}  ${who(c)}${l.commit ? ctx.c.dim(`  git ${short(l.commit)}`) : ''}`,
        );
        if (c.prompt) ctx.log(`  "${oneLine(c.prompt, 300)}"`);
        if (c.title) ctx.log(`  ${c.title}`);
        if (c.note) ctx.log(`  ${c.note}`);
      }
      last = key;
    }
    ctx.log(`  ${ctx.c.dim(String(l.line).padStart(5))}  ${l.text}`);
  }
  ctx.result({ file, lines: out });
}

const calm = (h: History, force?: boolean) => {
  const { working } = usage(() => h.sync());
  if (working.length && !force)
    throw new UsageError(
      `${working.join(' and ')} is working in this project now. Wait until it is done, or use --force`,
    );
};

export function undo(repo: Repo, ctx: Ctx, id: string, opts: { force?: boolean }): void {
  const h = open(repo);
  calm(h, opts.force);
  const c = mustFind(h, id);
  if (c.kind === 'imported')
    throw new UsageError(
      `${short(c.id)} is from before the history began, so its lines are not known here.${c.commits?.length ? ` Its commits are in git: git revert ${c.commits.map(short).join(' ')}` : ''}`,
    );
  if (c.kind === 'start')
    throw new UsageError('this is where the history begins: there is nothing before it');
  if (!c.files.length) throw new UsageError(`${short(c.id)} changed no files`);
  let made: string | null;
  try {
    made = h.undo(c.id);
  } catch {
    const later = h
      .changes()
      .filter(
        (x) =>
          Date.parse(x.at) > Date.parse(c.at) && x.files.some((f) => c.files.some((g) => g.path === f.path)),
      );
    throw new UsageError(
      `${short(c.id)} cannot be taken back alone: later changes touched the same lines (${later
        .slice(0, 5)
        .map((x) => short(x.id))
        .join(
          ', ',
        )}). Nothing was changed. Take those back first, or go back to a moment: ${CLI} restore <id>`,
    );
  }
  ctx.log(
    `${ctx.c.bold(`took back ${short(c.id)}`)}  ${plural(c.files.length, 'file')}: ${c.files
      .slice(0, 5)
      .map((f) => f.path)
      .join(', ')}`,
  );
  if (made) ctx.log(ctx.c.dim(`changed your mind? ${CLI} undo ${short(made)}`));
  ctx.result({ undone: c.id, change: made });
}

export function restore(
  repo: Repo,
  ctx: Ctx,
  cwd: string,
  id: string,
  file: string | undefined,
  opts: { force?: boolean },
): void {
  const h = open(repo);
  calm(h, opts.force);
  const c = mustFind(h, id);
  if (c.kind === 'imported')
    throw new UsageError(`${short(c.id)} is from before the history began: use git for it`);
  const path = file === undefined ? undefined : inside(repo, cwd, file);
  const made = usage(() => h.restore(c.id, path));
  ctx.log(
    made
      ? `${ctx.c.bold(`${path ?? 'the project'} is back as it was after ${short(c.id)}`)}  ${day(c.at)}`
      : 'nothing to do: it is already like that',
  );
  if (made) ctx.log(ctx.c.dim(`changed your mind? ${CLI} undo ${short(made)}`));
  ctx.result({ restored: c.id, change: made });
}

export function historyStatus(repo: Repo, ctx: Ctx) {
  const h = open(repo);
  const { working } = usage(() => h.sync());
  const all = h.changes().filter((c) => c.kind !== 'start');
  const on = TOOLS.filter((t) => isConnected(repo.root, t)).map((t) => t.name);
  ctx.log(
    `${ctx.c.bold('recording')}  ${on.length ? `${on.join(', ')}, and your own edits` : `your own edits only: run ${CLI} init to connect your AI tools`}`,
  );
  if (working.length) ctx.log(`  ${working.join(' and ')} is working now`);
  const last = all[0];
  if (last)
    ctx.log(
      `  last change  ${short(last.id)}  ${day(last.at)}  ${who(last)}${last.prompt ? `  "${oneLine(last.prompt, 60)}"` : ''}`,
    );
  const imported = h.imported().length;
  ctx.log(`  ${plural(all.length, 'change')} recorded${imported ? `, ${imported} from before` : ''}`);
  return { connected: on, working, recorded: all.length, imported, last: last ?? null };
}

export function stopRecording(repo: Repo, ctx: Ctx): void {
  const off = disconnect(repo.root);
  ctx.log(
    off.length
      ? `no longer recording ${off.join(', ')}. What was recorded is kept in .verctrl/history`
      : 'no AI tool was connected here',
  );
  ctx.log(ctx.c.dim(`start again: ${CLI} init   delete the history too: ${CLI} remove`));
  ctx.result({ disconnected: off });
}
