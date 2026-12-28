import { execFile } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { basename } from 'node:path';
import { commits } from '../commits.js';
import type { Ctx } from '../context.js';
import type { Change, History } from '../history.js';
import { CLI } from '../name.js';
import type { Repo } from '../repo.js';
import { day, gist, known, type LogOptions, oneLine, open, plural, short, usage } from './history.js';
import { currentLock } from './snapshot.js';

const YOU = 'you';
const UNKNOWN = 'not known';
const maker = (c: { tool?: string; model?: string }) => [c.tool, c.model].filter(Boolean).join(' · ');
const num = (n: number) => n.toLocaleString('en-US');
const date = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const span = (a: string, b: string) => (date(a) === date(b) ? date(a) : `${date(a)} to ${date(b)}`);

/** Written by a tool, not by a person or an AI: they would drown the rest. */
const GENERATED =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|[^/]*\.lock|[^/]*-lock\.(yaml|json)|bun\.lockb|go\.sum|[^/]*\.(min\.(js|css)|map|snap))$|(^|\/)(\.verctrl|node_modules|vendor|dist|build)\//;

const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) =>
  new Promise<string>((done) =>
    execFile(
      'git',
      args,
      { cwd, maxBuffer: 256 * 1024 * 1024, timeout: 20_000, ...(env ? { env } : {}) },
      (e, out) => done(e ? '' : out),
    ),
  );

/** For each line of a file, the commit it came from. */
async function origins(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  for (const m of (await git(cwd, ['blame', '--incremental', ...args], env)).matchAll(
    /^([0-9a-f]{40}) \d+ (\d+) (\d+)$/gm,
  ))
    for (let i = 0; i < Number(m[3]); i++) out.set(Number(m[2]) + i, m[1] as string);
  return out;
}

export interface Authors {
  lines: number;
  files: number;
  /** Files that were not counted because it took too long. */
  left: number;
  by: { who: string; lines: number }[];
  /** Lines from before the recording that are counted for the AI whose commit holds them. */
  older: number;
}

/** Who wrote each line that is in the project now. Lines older than the history are looked up in the project's git. */
export async function authors(repo: Repo, h: History, ms = 20_000): Promise<Authors> {
  const { ref, env } = h.reading;
  const until = Date.now() + ms;
  const own = new Map(h.changes().map((c) => [c.id, c]));
  const old = new Map<string, string>();
  if (repo.git) for (const c of commits(repo.root, ['-n', '20000'])) if (c.tool) old.set(c.sha, maker(c));
  for (const c of h.imported()) if (c.prompt) for (const sha of c.commits ?? []) old.set(sha, maker(c));

  // Only text files with something in them.
  const files = (await git(repo.root, ['grep', '-I', '-l', '-z', '-e', '', ref], env))
    .split('\0')
    .map((f) => f.slice(ref.length + 1))
    .filter((f) => f && !GENERATED.test(f));
  const by = new Map<string, number>();
  let older = 0;
  let done = 0;
  const count = (who: string) => by.set(who, (by.get(who) ?? 0) + 1);
  const next = files[Symbol.iterator]();
  const work = async () => {
    for (const f of next) {
      if (Date.now() > until) return;
      const lines = await origins(repo.root, [ref, '--', f], env);
      let before: Map<number, string> | undefined;
      for (const [line, id] of lines) {
        const c = own.get(id);
        if (c?.kind === 'ai') count(maker(c));
        else if (c?.kind === 'you' && !c.pulled) count(YOU);
        else {
          before ??= repo.git ? await origins(repo.root, ['--', f]) : new Map();
          const who = old.get(before.get(line) ?? '');
          if (who) older++;
          count(who ?? UNKNOWN);
        }
      }
      done++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, work));
  const list = [...by].map(([who, lines]) => ({ who, lines }));
  const rank = (w: string) => (w === UNKNOWN ? 1 : 0);
  return {
    lines: list.reduce((n, x) => n + x.lines, 0),
    files: done,
    left: files.length - done,
    by: list.sort((a, b) => rank(a.who) - rank(b.who) || b.lines - a.lines),
    older,
  };
}

const share = (n: number, all: number) => {
  const p = (100 * n) / all;
  return p > 0 && p < 1 ? '<1%' : p > 99 && p < 100 ? '>99%' : `${Math.round(p)}%`;
};
const size = (c: Change) =>
  c.files.reduce((n, f) => n + (f.again ? 0 : (f.added ?? 0) + (f.removed ?? 0)), 0);
const newest = (a: Change, b: Change) => Date.parse(b.at) - Date.parse(a.at);

/** How this project was built so far: with which AI, by how many prompts, and what they worked on. */
export async function summaryCommand(repo: Repo, ctx: Ctx, opts: LogOptions): Promise<void> {
  const h = open(repo);
  const { working } = usage(() => h.sync());
  const limited = [opts.since, opts.until, opts.tool, opts.model].some((x) => x !== undefined);
  const all = known(h, undefined, opts)
    .filter((c) => c.kind !== 'start')
    .sort(newest);
  const name = basename(repo.root);
  if (!all.length) {
    ctx.log(
      limited
        ? 'nothing matches'
        : `nothing has changed in ${name} since recording began. Give your AI tool a prompt, then try again`,
    );
    ctx.result({ project: name, prompts: 0, changes: 0 });
    return;
  }

  const prompts = all.filter((c) => c.prompt && !c.continued);
  const first = all.at(-1) as Change;
  const last = all[0] as Change;
  const days = new Set(all.map((c) => day(c.at).slice(0, 10))).size;
  const mine = all.filter((c) => c.kind === 'you' && !c.pulled).length;

  const tools = new Map<
    string,
    { who: string; prompts: number; files: Set<string>; first: string; last: string }
  >();
  for (const c of all) {
    if (!c.tool) continue;
    const who = maker(c);
    const t = tools.get(who) ?? { who, prompts: 0, files: new Set<string>(), first: c.at, last: c.at };
    if (c.prompt && !c.continued) t.prompts++;
    for (const f of c.files) if (!f.again) t.files.add(f.path);
    t.first = c.at;
    tools.set(who, t);
  }
  const used = [...tools.values()]
    // A prompt that was stopped before any model answered.
    .filter((t) => t.files.size || t.who.includes(' · '))
    .map((t) => ({ ...t, files: t.files.size }))
    .sort((a, b) => b.prompts - a.prompts || b.files - a.files);

  const touched = new Map<string, number>();
  for (const c of all)
    for (const f of c.files)
      if (!f.again && f.status !== 'D' && !GENERATED.test(f.path))
        touched.set(f.path, (touched.get(f.path) ?? 0) + 1);
  const hot = [...touched]
    .filter(([, n]) => n > 1)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([path, times]) => ({ path, times }));
  const big = all
    .filter((c) => c.prompt && size(c) > 0)
    .sort((a, b) => size(b) - size(a))
    .slice(0, 3);
  const code = limited ? null : await authors(repo, h);
  const lock = await currentLock(repo).catch(() => null);
  const inside = lock?.model.name && !lock.model.name.startsWith('$') ? lock.model.name : null;

  const { bold, dim } = ctx.c;
  ctx.log(`${bold(name)}  ${span(first.at, last.at)}`);
  ctx.log(
    `  ${[plural(prompts.length, 'prompt'), `${plural(days, 'day')} with changes`, ...(mine ? [`${plural(mine, 'edit')} of your own`] : [])].join(', ')}`,
  );
  if (inside) ctx.log(`  the app itself uses the model ${inside}`);
  if (working.length) ctx.log(`  ${working.join(' and ')} is working now: its changes are not in here yet`);

  if (code?.lines) {
    ctx.log(
      `\n${bold('Who wrote the code you have now')}  ${dim(`${num(code.lines)} lines in ${plural(code.files, 'file')}`)}`,
    );
    const w = Math.max(...code.by.map((x) => x.who.length));
    for (const x of code.by)
      ctx.log(
        `  ${x.who.padEnd(w)}  ${share(x.lines, code.lines).padStart(4)}  ${ctx.c.better('█'.repeat(Math.round((20 * x.lines) / code.lines)))}`.trimEnd(),
      );
    if (code.by.some((x) => x.who === UNKNOWN))
      ctx.log(dim('  not known: older than the recording, and no AI signed the commit'));
    if (code.older) ctx.log(dim('  lines from before the recording count for the AI that committed them'));
    if (code.left) ctx.log(dim(`  ${plural(code.left, 'more file')} not counted: it took too long`));
  }
  if (used.length) {
    ctx.log(`\n${bold('AI used')}`);
    const w = Math.max(...used.map((x) => x.who.length));
    for (const x of used)
      ctx.log(
        `  ${x.who.padEnd(w)}  ${plural(x.prompts, 'prompt').padEnd(11)}  ${plural(x.files, 'file').padEnd(9)}  ${dim(span(x.first, x.last))}`,
      );
  }
  if (hot.length) {
    ctx.log(`\n${bold('Changed most often')}`);
    for (const x of hot) ctx.log(`  ${`${x.times} times`.padStart(9)}  ${x.path}`);
  }
  const entry = (c: Change) => {
    // "yes" says nothing by itself: the answer does.
    const did = gist(c);
    ctx.log(
      `  ${short(c.id)}  ${dim(day(c.at).slice(0, 10))}  "${oneLine(c.prompt ?? '', 80)}"${did ? ` ${oneLine(did, 80)}` : ''}`,
    );
  };
  if (big.length && prompts.length > 3) {
    ctx.log(`\n${bold('Biggest changes')}`);
    for (const c of big) entry(c);
  }
  if (prompts.length) {
    ctx.log(`\n${bold('Latest prompts')}`);
    for (const c of prompts.slice(0, 5)) entry(c);
  }
  ctx.log(
    dim(`\none change: ${CLI} show <id>   only lately: ${CLI} summary --since 7d   everything: ${CLI} log`),
  );
  ctx.result({
    project: name,
    from: first.at,
    to: last.at,
    prompts: prompts.length,
    changes: all.length,
    days,
    your_edits: mine,
    app_model: inside,
    code,
    ai: used,
    changed_most: hot,
    biggest: big.map((c) => c.id),
    latest: prompts.slice(0, 5).map((c) => c.id),
    working,
  });
}
