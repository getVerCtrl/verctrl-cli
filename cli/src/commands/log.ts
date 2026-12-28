import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentLock, hashValue, shortHash, structuralDiff } from '@verctrl/core';
import type { Report } from '@verctrl/report';
import { parse } from 'yaml';
import type { Ctx } from '../context.js';
import { CLI } from '../name.js';
import { git, type Repo, UsageError } from '../repo.js';
import { readManifest, snapshotIndex } from '../snapshot.js';
import { buildWorking, describeDiff } from './snapshot.js';

interface Rehearsal {
  run: string;
  against: string;
  worse: number;
  better: number;
  same: number;
  blocked: boolean;
  at: string;
}
export interface Version {
  hash: string;
  at: string;
  model: string;
  /** Other models the app's code names. */
  other_models: string[];
  message: string;
  author?: string;
  /** Who else wrote the commit: coding assistants sign as co-authors. */
  with?: string[];
  commit?: string;
  changes: string[];
  model_changed: boolean;
  rehearsal?: Rehearsal;
}

const lockOf = (raw: string): AgentLock | null => {
  try {
    const r = AgentLock.safeParse(parse(raw));
    return r.success ? r.data : null;
  } catch {
    return null; // a merge left markers in it
  }
};

/** The last rehearsal of each version, from the runs on this machine. */
async function rehearsals(repo: Repo): Promise<Map<string, Rehearsal>> {
  const dir = repo.path('.verctrl', 'runs');
  const out = new Map<string, Rehearsal>();
  for (const id of existsSync(dir) ? (await readdir(dir)).sort() : []) {
    const raw = await readFile(join(dir, id, 'report.json'), 'utf8').catch(() => null);
    if (!raw) continue;
    const r = JSON.parse(raw) as Report;
    // A run on the version itself (a model trial compares it with itself on another model).
    out.set(r.candidate.lock, {
      run: id,
      against: r.baseline.model === r.candidate.model ? shortHash(r.baseline.lock) : r.baseline.model,
      worse: r.counts.worse,
      better: r.counts.better,
      same: r.counts.same,
      blocked: r.verdict.blocked,
      at: r.generated_at,
    });
  }
  return out;
}

type Raw = Omit<Version, 'changes' | 'model_changed' | 'model' | 'other_models'> & { lock: AgentLock };

/** Every saved version, oldest first: git has the shared ones, the snapshot index the ones only saved here. */
async function versions(repo: Repo): Promise<Raw[]> {
  const out: Raw[] = [];
  if (repo.git) {
    const S = '\x1f';
    const format = ['%H', '%cI', '%an', '%s', '%(trailers:key=Co-authored-by,valueonly,separator=%x1e)'].join(
      S,
    );
    const text = await git(repo.root, ['log', '--reverse', `--format=${format}`, '--', 'agent.lock']).catch(
      () => '',
    );
    for (const row of text.split('\n').filter(Boolean)) {
      const [commit = '', at = '', author = '', message = '', co = ''] = row.split(S);
      const raw = await git(repo.root, ['show', `${commit}:./agent.lock`]).catch(() => '');
      const lock = lockOf(raw);
      if (!lock) continue;
      const others = co
        .split('\x1e')
        .map((x) => x.replace(/<[^>]*>/g, '').trim())
        .filter(Boolean);
      out.push({
        hash: hashValue(lock),
        at,
        author,
        message,
        commit,
        lock,
        ...(others.length ? { with: others } : {}),
      });
    }
  }
  const shared = new Set(out.map((v) => v.hash));
  for (const e of await snapshotIndex(repo)) {
    if (shared.has(e.hash)) continue;
    const m = await readManifest(repo, e.hash);
    if (m) out.push({ hash: e.hash, at: e.at, message: e.message, lock: m.lock });
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

const otherModels = (l: AgentLock) => [
  ...new Set((l.code ?? []).flatMap((f) => f.models).filter((m) => m !== l.model.name)),
];
const modelsOf = (l: AgentLock) => JSON.stringify([l.model.provider, l.model.name, otherModels(l).sort()]);

export async function logCommand(
  repo: Repo,
  ctx: Ctx,
  opts: { models?: boolean; n?: number },
): Promise<void> {
  const raw = await versions(repo);
  if (!raw.length)
    throw new UsageError(`no versions yet. Save the first one: ${CLI} commit -m "first version"`);
  const runs = await rehearsals(repo);
  const all: Version[] = [];
  let before: AgentLock | null = null;
  for (const { lock, ...v } of raw) {
    // The same version again (a merge, or a commit that changed only the file's comments).
    if (before && hashValue(before) === v.hash) continue;
    const rehearsal = runs.get(v.hash);
    all.push({
      ...v,
      model: `${lock.model.provider}/${lock.model.name}`,
      other_models: otherModels(lock),
      changes: before ? describeDiff(structuralDiff(before, lock)) : ['first version'],
      model_changed: !before || modelsOf(before) !== modelsOf(lock),
      ...(rehearsal ? { rehearsal } : {}),
    });
    before = lock;
  }
  const shown = all
    .filter((v) => !opts.models || v.model_changed)
    .reverse()
    .slice(0, opts.n ?? 20);

  const { built } = await buildWorking(repo).catch(() => ({ built: null }));
  if (built && before && built.hash !== hashValue(before)) {
    const lines = describeDiff(structuralDiff(before, built.lock));
    if (lines.length) {
      ctx.log(ctx.c.bold('not saved yet'));
      for (const l of lines) ctx.log(`  ${l}`);
      ctx.log('');
    }
  }
  for (const v of shown) {
    const who = [v.author, v.with?.length ? `with ${v.with.join(', ')}` : ''].filter(Boolean).join(' ');
    ctx.log(
      `${ctx.c.bold(`agent@${shortHash(v.hash)}`)}  ${v.at.slice(0, 10)}  ${v.model}${v.other_models.length ? ctx.c.dim(` (also ${v.other_models.join(', ')})`) : ''}`,
    );
    ctx.log(
      ctx.c.dim(
        `  ${[v.message ? `"${v.message}"` : '', who, v.commit ? `git ${v.commit.slice(0, 7)}` : 'only on this machine'].filter(Boolean).join('  ')}`,
      ),
    );
    for (const c of v.changes) ctx.log(`  ${c}`);
    const r = v.rehearsal;
    if (r)
      ctx.log(
        `  rehearsed against ${r.against}: ${ctx.c.worse(`${r.worse} worse`)}, ${ctx.c.better(`${r.better} better`)}, ${r.same} same${r.blocked ? ctx.c.worse(', blocked') : ''}`,
      );
    ctx.log('');
  }
  if (shown.length < all.length)
    ctx.log(
      ctx.c.dim(
        `${shown.length} of ${all.length} versions${opts.models ? ' (those that changed a model)' : ''}. More: ${CLI} versions -n ${all.length}`,
      ),
    );
  ctx.log(ctx.c.dim(`go back to one: ${CLI} checkout <version>   compare two: ${CLI} diff <a> <b>`));
  ctx.result({ versions: shown, total: all.length });
}
