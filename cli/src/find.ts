import { spawnSync } from 'node:child_process';
import type { Change, History } from './history.js';

/** Where a change matched: its prompt, the answer, a commit, a note, a file name, or a line it changed. */
export interface Hit {
  where: 'prompt' | 'answer' | 'commit' | 'note' | 'file' | 'line';
  text: string;
  file?: string;
  sign?: '+' | '-';
}

/** The words to look for. Words in quotes, also when the shell passed them as one, stay together. */
export function wordsOf(args: string[]): string[] {
  const out: string[] = [];
  for (const a of args.length > 1 ? args.map((x) => (/\s/.test(x) ? `"${x.replaceAll('"', '')}"` : x)) : args)
    for (const m of a.matchAll(/"([^"]+)"|(\S+)/g)) {
      const w = (m[1] ?? m[2] ?? '').replaceAll('"', '').trim().toLowerCase();
      if (w) out.push(w);
    }
  return [...new Set(out)];
}

/** A day (2026-12-27), a moment, or a time ago: today, yesterday, 3d, 2w, 5h. `end`: a day counts to its end. */
export function moment(text: string, end = false, now = new Date()): number | null {
  const t = text.trim().toLowerCase();
  const ago = /^(\d{1,5})\s*([hdw])$/.exec(t);
  if (ago)
    return now.getTime() - Number(ago[1]) * { h: 3600e3, d: 86400e3, w: 604800e3 }[ago[2] as 'h' | 'd' | 'w'];
  let d: Date;
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (t === 'today' || t === 'yesterday')
    d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (t === 'yesterday' ? 1 : 0));
  else if (ymd) {
    // In the person's own time zone, as `log` shows it.
    d = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
    if (d.getMonth() !== Number(ymd[2]) - 1) return null;
  } else {
    const exact = /^\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}/.test(t) ? Date.parse(text.trim()) : Number.NaN;
    return Number.isFinite(exact) ? exact : null;
  }
  return end ? new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() - 1 : d.getTime();
}

/** The part of a text around the first of the words, on one line. */
export function around(text: string, words: string[], n = 100): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const low = t.toLowerCase();
  const at = Math.min(...words.map((w) => low.indexOf(w)).filter((i) => i >= 0), t.length);
  const from = at === t.length ? 0 : Math.max(0, Math.min(at - Math.floor(n / 3), t.length - n));
  return `${from ? '…' : ''}${t.slice(from, from + n).trim()}${from + n < t.length ? '…' : ''}`;
}

/** Changed lines that hold every word, by commit. Git narrows it down, so only matching files are read. */
function linesIn(
  cwd: string,
  words: string[],
  where: string[],
  env?: NodeJS.ProcessEnv,
): Map<string, Hit[]> | null {
  const longest = [...words].sort((a, b) => b.length - a.length)[0] as string;
  const r = spawnSync(
    'git',
    [
      ...[
        '-c',
        'core.quotepath=false',
        'log',
        '--format=%x1e%H',
        '-p',
        '-U0',
        '--no-renames',
        '--no-ext-diff',
      ],
      ...['--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--relative', '-i', '-E'],
      `-G${longest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      ...where,
    ],
    { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 20_000, ...(env ? { env } : {}) },
  );
  if (r.error || r.status !== 0) return null;
  const out = new Map<string, Hit[]>();
  for (const block of r.stdout.split('\x1e').slice(1)) {
    const [sha = '', ...rows] = block.split('\n');
    const hits: Hit[] = [];
    let file = '';
    let old = '';
    let head = true;
    for (const l of rows) {
      if (l.startsWith('diff --git ')) head = true;
      else if (l.startsWith('@@')) head = false;
      else if (head && l.startsWith('--- a/')) old = l.slice(6).replace(/\t$/, '');
      else if (head && l.startsWith('+++ '))
        file = l.startsWith('+++ b/') ? l.slice(6).replace(/\t$/, '') : old;
      else if (!head && /^[+-]/.test(l)) {
        const low = l.slice(1).toLowerCase();
        if (words.every((w) => low.includes(w)))
          hits.push({ where: 'line', text: l.slice(1).trim(), file, sign: l[0] as '+' | '-' });
      }
    }
    if (hits.length) out.set(sha.trim(), hits);
  }
  return out;
}

/**
 * The changes that hold every word: together in what is known about them (prompt, answer, commit, files), or in one
 * line they changed. Those whose prompt or commit title has the words come first, then the rest, in the order given.
 */
export function search(
  h: History,
  list: Change[],
  words: string[],
): { found: { change: Change; hits: Hit[] }[]; asked: number; linesSkipped: boolean } {
  const own = h.linesWith((cwd, where, env) => linesIn(cwd, words, where, env));
  const git = list.some((c) => c.kind === 'imported' && c.commits?.length)
    ? linesIn(h.root, words, ['--no-merges', '-n', '5000'])
    : new Map<string, Hit[]>();
  const asked: { change: Change; hits: Hit[] }[] = [];
  const other: typeof asked = [];
  for (const c of list) {
    const facts: Hit[] = [
      ...(c.prompt ? [{ where: 'prompt' as const, text: c.prompt }] : []),
      ...(c.said ? [{ where: 'answer' as const, text: c.said }] : []),
      ...(c.title ? [{ where: 'commit' as const, text: c.title }] : []),
      ...(c.pulled ?? []).map((p) => ({ where: 'commit' as const, text: p.title })),
      ...(c.note ? [{ where: 'note' as const, text: c.note }] : []),
      ...c.files.map((f) => ({ where: 'file' as const, text: f.path })),
    ];
    const has = (f: Hit, w: string) => f.text.replace(/\s+/g, ' ').toLowerCase().includes(w);
    const known = words.every((w) => facts.some((f) => has(f, w)));
    const lines =
      c.kind === 'imported' ? (c.commits ?? []).flatMap((s) => git?.get(s) ?? []) : (own?.get(c.id) ?? []);
    const hits = [...(known ? facts.filter((f) => words.some((w) => has(f, w))) : []), ...lines];
    if (!hits.length) continue;
    // What was asked for in these words comes first: a common word is in many answers and lines.
    const title = facts.filter((f) => ['prompt', 'commit', 'note'].includes(f.where));
    (words.every((w) => title.some((f) => has(f, w))) ? asked : other).push({ change: c, hits });
  }
  return { found: [...asked, ...other], asked: asked.length, linesSkipped: !own || !git };
}
