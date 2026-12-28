import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { commits } from '../commits.js';
import type { Ctx } from '../context.js';
import { type Change, type FileChange, History, HistoryError } from '../history.js';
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

const usage = <T>(fn: () => T): T => {
  try {
    return fn();
  } catch (e) {
    throw e instanceof HistoryError ? new UsageError(e.message) : e;
  }
};
const open = (repo: Repo): History => {
  const h = new History(repo.root);
  if (!h.exists) throw new UsageError('no history here yet. Start it with: verctrl init');
  copyRecorder(repo.root);
  return h;
};
const day = (iso: string) => {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};
const short = (id: string) => id.slice(0, 7);
const oneLine = (s: string, n = 100) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const sum = (files: FileChange[], k: 'added' | 'removed') => files.reduce((n, f) => n + (f[k] ?? 0), 0);
const who = (c: Change) => {
  if (c.pulled && c.kind === 'you')
    return `pulled from git: ${[...new Set(c.pulled.map((p) => p.tool ?? p.author))].join(', ')}`;
  return c.kind === 'you' ? 'you' : [c.tool, c.model].filter(Boolean).join(' · ') || c.by || 'git';
};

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
        `  ${s.t.name} is not connected: ${s.t.file} is not plain JSON. Fix it and run verctrl init again`,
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
  all?: boolean;
  tool?: string;
  model?: string;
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
  const has = (v: string | undefined, want?: string) =>
    !want || !!v?.toLowerCase().includes(want.toLowerCase());
  const all = [
    ...h.changes(path),
    ...h
      .imported()
      .reverse()
      .filter((c) => !path || c.files.some((f) => f.path === path)),
  ].filter((c) => has(c.tool, opts.tool) && has(c.model, opts.model));
  const quiet = all.filter((c) => !c.files.length && !c.commits?.length && c.kind !== 'start');
  const list = opts.all ? all : all.filter((c) => !quiet.includes(c));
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
  if (!shown.length) ctx.log(path ? `nothing recorded for ${path}` : 'nothing matches');
  if (shown.length < list.length)
    ctx.log(ctx.c.dim(`${shown.length} of ${list.length}. More: verctrl log -n ${list.length}`));
  if (!opts.all && quiet.length)
    ctx.log(ctx.c.dim(`${plural(quiet.length, 'prompt')} that changed no files: verctrl log --all`));
  if (shown.length)
    ctx.log(
      ctx.c.dim(
        'one change: verctrl show <id>   why a line is there: verctrl why <file>:<line>   take one back: verctrl undo <id>',
      ),
    );
  ctx.result({ changes: shown, total: list.length, without_files: quiet.length, working });
}

const mustFind = (h: History, id: string): Change => {
  if (!/^[0-9a-f]{4,40}$/i.test(id))
    throw new UsageError(`"${id}" is not the id of a change. See them with: verctrl log`);
  const c = usage(() => h.find(id));
  if (!c) throw new UsageError(`no change ${id}. See them with: verctrl log`);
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
      ctx.log(ctx.c.dim(`… ${lines.length - 400} more lines. All of it: verctrl --json show ${short(c.id)}`));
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
    throw new UsageError(`${file} is not there any more. Its history: verctrl log ${file}`);
  const { working } = usage(() => h.sync());
  const lines = usage(() => h.blame(file, Number(m[2]), m[3] ? Number(m[3]) : undefined));
  const known = new Map(h.changes().map((c) => [c.id, c]));
  const out = lines.map((l) => {
    const c = l.id ? known.get(l.id) : undefined;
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
        )}). Nothing was changed. Take those back first, or go back to a moment: verctrl restore <id>`,
    );
  }
  ctx.log(
    `${ctx.c.bold(`took back ${short(c.id)}`)}  ${plural(c.files.length, 'file')}: ${c.files
      .slice(0, 5)
      .map((f) => f.path)
      .join(', ')}`,
  );
  if (made) ctx.log(ctx.c.dim(`changed your mind? verctrl undo ${short(made)}`));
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
  if (made) ctx.log(ctx.c.dim(`changed your mind? verctrl undo ${short(made)}`));
  ctx.result({ restored: c.id, change: made });
}

export function historyStatus(repo: Repo, ctx: Ctx) {
  const h = open(repo);
  const { working } = usage(() => h.sync());
  const all = h.changes().filter((c) => c.kind !== 'start');
  const on = TOOLS.filter((t) => isConnected(repo.root, t)).map((t) => t.name);
  ctx.log(
    `${ctx.c.bold('recording')}  ${on.length ? `${on.join(', ')}, and your own edits` : 'your own edits only: run verctrl init to connect your AI tools'}`,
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
  ctx.log(ctx.c.dim('start again: verctrl init'));
  ctx.result({ disconnected: off });
}
