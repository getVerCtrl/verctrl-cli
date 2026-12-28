import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AgentLock,
  type Config,
  canonicalYaml,
  changeTypes,
  type DiffEntry,
  editSize,
  hashValue,
  shortHash,
  structuralDiff,
  WorldLock,
} from '@verctrl/core';
import { parse, parseDocument } from 'yaml';
import type { Ctx } from '../context.js';
import { CLI } from '../name.js';
import { git, loadConfig, loadRules, type Repo, UsageError, writeFileEnsured } from '../repo.js';
import { appCode, modelFiles } from '../scan.js';
import {
  buildSnapshot,
  componentFiles,
  configAt,
  hasBlob,
  readLockFrom,
  resolveSource,
  SETUP_FILES,
  type SnapshotSource,
  snapshotIndex,
  storeSnapshot,
  withCode,
  workingTree,
} from '../snapshot.js';

/** The first words of every check `verctrl ci` writes. */
export const WRITTEN_BY_CI = '# Written by verctrl ci.';
const SCENARIOS = '.verctrl/scenarios/scenarios.jsonl';

export const LOCK_HEADER =
  '# agent.lock: written by verctrl, do not edit by hand. https://verctrl.com/docs/lockfiles\n';

export async function currentLock(repo: Repo): Promise<AgentLock | null> {
  return readLockFrom(workingTree(repo));
}

export async function buildWorking(repo: Repo) {
  const config = await withCode(repo, await loadConfig(repo));
  const rules = await loadRules(repo);
  const prev = await currentLock(repo);
  const built = await buildSnapshot(workingTree(repo), config, rules, prev);
  built.warnings.push(...(await pinnedElsewhere(repo, config)));
  return { config, rules, built };
}

/** A model pinned in the config hides a switch made in the code: say so when the two disagree. */
async function pinnedElsewhere(repo: Repo, config: Config): Promise<string[]> {
  const { name, provider } = config.components.model;
  if (!name || provider === 'fixture') return [];
  const src = workingTree(repo);
  const files = modelFiles(await appCode(src, await src.list('**/*')));
  const first = files.find((f) => f.ai && f.models.length);
  if (!first || files.some((f) => f.models.some((m) => m.name === name))) return [];
  const m = first.models[0];
  return [
    `the config pins the model to ${name}, but your code uses ${m?.name} (${first.path}:${m?.line}). ` +
      `To follow the code, replace "name: ${name}" with "from: ${first.path}" in .verctrl/config.yaml`,
  ];
}

/** What `init` and `ci` wrote outside .verctrl: their lines in .gitignore (unless it has other edits) and the check. */
async function ownFiles(repo: Repo): Promise<string[]> {
  const out: string[] = [];
  const gi = repo.path('.gitignore');
  if (existsSync(gi)) {
    const tracked = await git(repo.root, ['ls-files', '--', '.gitignore']);
    const edits = tracked
      ? await git(repo.root, ['diff', 'HEAD', '-U0', '--', '.gitignore']).catch(() => '')
      : '';
    const lines = edits.split('\n').filter((l) => /^[+-](?![+-]{2} )/.test(l) && l.length > 1);
    if (lines.every((l) => /verctrl/i.test(l))) out.push(gi);
  }
  const dir = join(await git(repo.root, ['rev-parse', '--show-toplevel']), '.github', 'workflows');
  for (const f of existsSync(dir) ? await readdir(dir) : [])
    if (/^verctrl.*\.yml$/.test(f) && (await readFile(join(dir, f), 'utf8')).startsWith(WRITTEN_BY_CI))
      out.push(join(dir, f));
  const gl = repo.path('.verctrl', 'gitlab-ci.yml');
  if (existsSync(gl)) out.push(gl);
  return out;
}

/** Keeps the config in step with the code: the files that choose a model, and where the main one is written. */
async function saveCode(repo: Repo, config: Config, nth: number | undefined): Promise<void> {
  const path = repo.path('.verctrl', 'config.yaml');
  const doc = parseDocument(await readFile(path, 'utf8'));
  const { code } = config.components;
  const before = doc.getIn(['components', 'code']) as { toJSON(): string[] } | undefined;
  let changed = false;
  if (code && JSON.stringify(before?.toJSON() ?? []) !== JSON.stringify(code)) {
    doc.setIn(['components', 'code'], code);
    changed = true;
  }
  if (nth) {
    doc.setIn(['components', 'model', 'nth'], nth);
    changed = true;
  }
  if (changed) await writeFileEnsured(path, doc.toString({ lineWidth: 0 }));
}

export async function commitSnapshot(
  repo: Repo,
  ctx: Ctx,
  opts: { message?: string; gitCommit?: boolean },
): Promise<void> {
  const { built, config } = await buildWorking(repo);
  const prev = await currentLock(repo);
  const prevHash = prev ? hashValue(prev) : null;
  for (const w of built.warnings) ctx.log(ctx.c.worse(`warning: ${w}`));
  await saveCode(repo, config, built.modelNth);
  await writeFileEnsured(repo.path('agent.lock'), LOCK_HEADER + canonicalYaml(built.lock));
  let commit: string | undefined;
  if (opts.gitCommit && opts.message && repo.git) {
    const paths = [
      'agent.lock',
      '.verctrl/config.yaml',
      '.verctrl/rules.yaml',
      '.verctrl/twins',
      'world.lock',
      ...Object.keys(built.files),
    ].filter((p) => !p.includes('#') && existsSync(repo.path(p)));
    paths.push(...(await ownFiles(repo)));
    await git(repo.root, ['add', '--', ...paths]);
    // scenarios.commit: the masked situations, so CI and teammates have them. Never the folder's other files:
    // tokens.jsonl holds what was masked.
    if (config.scenarios.commit && existsSync(repo.path(SCENARIOS))) {
      await git(repo.root, ['add', '-f', '--', SCENARIOS]);
      paths.push(SCENARIOS);
    }
    // Only these files: whatever else is staged stays staged.
    const staged = (
      await git(repo.root, ['diff', '--cached', '--no-renames', '--name-only', '-z', '--', ...paths])
    )
      .split('\0')
      .filter(Boolean)
      .map((p) => `:(top,literal)${p}`);
    if (staged.length) {
      await git(repo.root, ['commit', '--only', '-m', opts.message, '--', ...staged]);
      commit = await git(repo.root, ['rev-parse', 'HEAD']);
    }
  }
  await storeSnapshot(repo, built, opts.message ?? '', commit);
  const changed = prevHash !== built.hash;
  ctx.log(
    `${changed ? 'snapshot' : 'unchanged'} agent@${shortHash(built.hash)}${prevHash && changed ? ` (was agent@${shortHash(prevHash)})` : ''}${commit ? `  git ${commit.slice(0, 7)}` : ''}`,
  );
  if (prev && changed)
    for (const line of describeDiff(structuralDiff(prev, built.lock))) ctx.log(`  ${line}`);
  ctx.result({
    hash: built.hash,
    short: shortHash(built.hash),
    changed,
    previous: prevHash,
    git_commit: commit ?? null,
    warnings: built.warnings,
    lock: built.lock,
  });
}

/** Plain-English lines for a lockfile diff, used by status, diff and the report. */
export function describeDiff(diff: DiffEntry[]): string[] {
  const out: string[] = [];
  const val = (v: unknown) =>
    typeof v === 'string' && v.startsWith('sha256:') ? shortHash(v) : JSON.stringify(v);
  const seen = new Set<string>();
  for (const d of diff) {
    const top = d.path.split(/[.[]/)[0] ?? d.path;
    if (top === 'model') {
      if (d.path === 'model.pinned_at') continue;
      out.push(`model ${d.path.replace('model.', '')}: ${val(d.before)} → ${val(d.after)}`);
    } else if (top === 'prompt') {
      if (seen.has('prompt')) continue;
      seen.add('prompt');
      const v = diff.find((x) => x.path === 'prompt.version');
      out.push(`prompt edited${v ? ` (${v.before} → ${v.after})` : ''}`);
    } else if (top === 'tools') {
      const name = /\[([^\]]+)\]/.exec(d.path)?.[1] ?? '';
      if (seen.has(`tool:${name}`)) continue;
      seen.add(`tool:${name}`);
      out.push(
        d.kind === 'added' && !d.path.includes('].')
          ? `tool ${name} added`
          : d.kind === 'removed' && !d.path.includes('].')
            ? `tool ${name} removed`
            : `tool ${name} changed`,
      );
    } else if (top === 'knowledge') {
      const name = /\[([^\]]+)\]/.exec(d.path)?.[1] ?? '';
      if (seen.has(`k:${name}`)) continue;
      seen.add(`k:${name}`);
      const docs = diff.find((x) => x.path === `knowledge[${name}].documents`);
      out.push(`knowledge ${name} updated${docs ? ` (${docs.before} → ${docs.after} documents)` : ''}`);
    } else if (top === 'context') {
      const name = /\[([^\]]+)\]/.exec(d.path)?.[1] ?? '';
      out.push(`policy ${name} ${d.kind === 'changed' ? 'changed' : d.kind}`);
    } else if (top === 'config') {
      out.push(`config ${d.path.replace('config.', '')}: ${val(d.before)} → ${val(d.after)}`);
    } else if (top === 'code') {
      out.push(...describeCode(diff, d, seen));
    } else if (top === 'deps') {
      out.push('dependencies changed');
    } else if (top === 'evals') {
      if (seen.has('evals')) continue;
      seen.add('evals');
      const n = diff.find((x) => x.path === 'evals.rules');
      out.push(`rules changed${n ? ` (${n.before} → ${n.after})` : ''}`);
    } else {
      out.push(`${d.path} ${d.kind}`);
    }
  }
  return out;
}

/** One line for a changed source file: the models it names when those changed, else that it changed. */
function describeCode(diff: DiffEntry[], d: DiffEntry, seen: Set<string>): string[] {
  type File = { path: string; models?: string[] };
  if (d.path === 'code') {
    const files = (v: unknown) => ((v as File[] | undefined) ?? []).map((f) => f.path).join(', ');
    return [d.after ? `now tracking code: ${files(d.after)}` : `no longer tracking code: ${files(d.before)}`];
  }
  const path = /^code\[(.+?)\](\.|$)/.exec(d.path)?.[1] ?? '';
  if (seen.has(`code:${path}`)) return [];
  seen.add(`code:${path}`);
  if (d.path === `code[${path}]`) return [`${path} ${d.kind}`];
  const models = diff.find((x) => x.path === `code[${path}].models`);
  const before = (models?.before as string[] | undefined) ?? [];
  const after = (models?.after as string[] | undefined) ?? [];
  const main = diff.find((x) => x.path === 'model.name');
  const gone = before.filter((m) => !after.includes(m) && m !== main?.before);
  const fresh = after.filter((m) => !before.includes(m) && m !== main?.after);
  return gone.length || fresh.length
    ? [`models in ${path}: ${gone.join(', ') || '(none)'} → ${fresh.join(', ') || '(none)'}`]
    : [`code changed: ${path}`];
}

export async function statusCommand(repo: Repo, ctx: Ctx): Promise<void> {
  const { built } = await buildWorking(repo);
  const committed = await currentLock(repo);
  if (!committed) {
    ctx.log(`no agent.lock yet. Run \`${CLI} commit -m "first snapshot"\`.`);
    ctx.result({ committed: null, working: built.hash, changes: [] });
    return;
  }
  const lines = describeDiff(structuralDiff(committed, built.lock));
  ctx.log(
    `agent@${shortHash(hashValue(committed))} ${lines.length ? `→ working tree agent@${shortHash(built.hash)}` : '(working tree matches)'}`,
  );
  for (const l of lines) ctx.log(`  ${l}`);
  if (!lines.length) ctx.log('  nothing changed since the last snapshot');
  for (const w of built.warnings) ctx.log(ctx.c.worse(`  warning: ${w}`));
  ctx.result({ committed: hashValue(committed), working: built.hash, changes: lines });
}

export async function branchCommand(repo: Repo, ctx: Ctx, name: string): Promise<void> {
  if (!repo.git)
    throw new UsageError('verctrl branch maps to git branches; this directory is not a git repository');
  await git(repo.root, ['checkout', '-b', name]);
  ctx.log(`on new branch ${name}`);
  ctx.result({ branch: name });
}

async function lockFor(repo: Repo, ref: string): Promise<{ lock: AgentLock; source: SnapshotSource }> {
  if (ref === '' || ref === 'working' || ref === '.') {
    const { built } = await buildWorking(repo);
    return { lock: built.lock, source: workingTree(repo) };
  }
  const { source, lock } = await resolveSource(repo, ref);
  if (lock) return { lock, source };
  throw new UsageError(`${ref} has no agent.lock`);
}

export async function diffCommand(repo: Repo, ctx: Ctx, spec: string, other?: string): Promise<void> {
  const [a, b] =
    other !== undefined ? [spec, other] : spec.includes('...') ? spec.split('...') : [spec, 'working'];
  const A = await lockFor(repo, a ?? '');
  const B = await lockFor(repo, b ?? 'working');
  const diff = structuralDiff(A.lock, B.lock);
  const promptA = (await Promise.all(A.lock.prompt.files.map((f) => A.source.read(f.path)))).join('\n');
  const promptB = (await Promise.all(B.lock.prompt.files.map((f) => B.source.read(f.path)))).join('\n');
  const types = changeTypes(A.lock, B.lock, { prompt: editSize(promptA, promptB) });
  ctx.log(`agent@${shortHash(hashValue(A.lock))} → agent@${shortHash(hashValue(B.lock))}`);
  for (const l of describeDiff(diff)) ctx.log(`  ${l}`);
  if (!diff.length) ctx.log('  identical');
  if (types.length)
    ctx.log(
      ctx.c.dim(`  change types: ${types.map((t) => t.type + (t.size ? `:${t.size}` : '')).join(', ')}`),
    );
  // Worlds, when both sides have one.
  const wa = await A.source.read('world.lock');
  const wb = await B.source.read('world.lock');
  let worldDiff: DiffEntry[] = [];
  if (wa && wb) {
    worldDiff = structuralDiff(WorldLock.parse(parse(wa)), WorldLock.parse(parse(wb)));
    if (worldDiff.length) {
      ctx.log('world:');
      for (const d of worldDiff) ctx.log(`  ${d.path} ${d.kind}`);
    }
  }
  ctx.result({
    a: hashValue(A.lock),
    b: hashValue(B.lock),
    diff,
    change_types: types,
    world_diff: worldDiff,
  });
}

export function explainLock(lock: AgentLock): string[] {
  const L = [
    `${lock.agent} uses ${lock.model.provider} model ${lock.model.name} (pinned ${lock.model.pinned_at})${
      Object.keys(lock.model.params).length
        ? ` with ${Object.entries(lock.model.params)
            .map(([k, v]) => `${k} ${JSON.stringify(v)}`)
            .join(', ')}`
        : ''
    }.`,
    `Its instructions are at version ${lock.prompt.version}${lock.prompt.files.length ? `, from ${lock.prompt.files.map((f) => f.path).join(', ')}` : ''}.`,
    lock.tools.length
      ? `It can use ${lock.tools.length} tool${lock.tools.length === 1 ? '' : 's'}: ${lock.tools.map((t) => `${t.name}@${t.version}`).join(', ')}.`
      : 'It has no tools.',
  ];
  if (lock.knowledge.length)
    L.push(`It knows ${lock.knowledge.map((k) => `${k.id} (${k.documents} documents)`).join(', ')}.`);
  if (lock.context.policies.length)
    L.push(`Policies: ${lock.context.policies.map((p) => p.name).join(', ')}.`);
  if (Object.keys(lock.config).length)
    L.push(
      `Config: ${Object.entries(lock.config)
        .map(([k, v]) => `${k} ${JSON.stringify(v)}`)
        .join(', ')}.`,
    );
  L.push(`It is checked against ${lock.evals.rules} rule${lock.evals.rules === 1 ? '' : 's'}.`);
  return L;
}

export async function explainCommand(repo: Repo, ctx: Ctx, ref: string): Promise<void> {
  if (/^w-\d+$/.test(ref) || ref === 'world') {
    const raw = await readFile(repo.path('world.lock'), 'utf8').catch(() => null);
    if (!raw) throw new UsageError(`no world.lock. Run \`${CLI} world build\`.`);
    const w = WorldLock.parse(parse(raw));
    if (ref !== 'world' && ref !== w.world)
      throw new UsageError(`no world ${ref} here: world.lock holds ${w.world}.`);
    const lines = [
      `World ${w.world} for ${w.agent}${w.parent ? ` (built on ${w.parent})` : ''}: ${w.scenarios.count} scenarios, ${w.scenarios.from_incidents} from incidents.`,
      `Tools answer by: ${w.tool_twins.map((t) => `${t.name} ${t.kind}`).join(', ') || 'none'}.`,
      `Customers are simulated by ${w.counterparty.model}. ${w.verifiers.count} verifiers.`,
      w.calibration.calibrated_at
        ? `Calibrated ${w.calibration.calibrated_at}, error ${((w.calibration.error ?? 0) * 100).toFixed(1)}%.`
        : 'Not calibrated yet.',
    ];
    for (const l of lines) ctx.log(l);
    ctx.result({ world: w, explanation: lines });
    return;
  }
  const { lock } = await lockFor(repo, ref);
  const lines = explainLock(lock);
  ctx.log(`agent@${shortHash(hashValue(lock))}`);
  for (const l of lines) ctx.log(`  ${l}`);
  ctx.result({ hash: hashValue(lock), lock, explanation: lines });
}

/** Whether what is on disk can be got back: it is committed in git, or stored with a snapshot. */
async function isSaved(repo: Repo, path: string, content: Buffer): Promise<boolean> {
  if (await hasBlob(repo, content)) return true;
  if (!repo.git) return false;
  const tracked = await git(repo.root, ['ls-files', '--', `:(literal)${path}`]).catch(() => '');
  return !!tracked && !(await git(repo.root, ['status', '--porcelain', '--', `:(literal)${path}`]));
}

export async function checkoutCommand(
  repo: Repo,
  ctx: Ctx,
  ref: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  const { source, lock } = await resolveSource(repo, ref);
  if (!lock) throw new UsageError(`${ref} has no agent.lock`);
  const now = workingTree(repo);
  const config = await loadConfig(repo);
  const wanted = new Map<string, Buffer>();
  const files = source.files ?? (await componentFiles(source, await configAt(source, config)));
  for (const p of [...files, ...SETUP_FILES]) {
    const b = await source.bytes(p);
    if (b) wanted.set(p, b);
  }
  // Component files the snapshot does not have would still be part of the agent: they go.
  const extra = (await componentFiles(now, config, { code: false })).filter((p) => !wanted.has(p));

  const restored: string[] = [];
  const unsaved: string[] = [];
  for (const p of [...wanted.keys(), ...extra]) {
    const b = await now.bytes(p);
    const want = wanted.get(p);
    // Up to 0.1.4 a snapshot held binary files decoded as text: such a copy of an unchanged file is no change.
    if (b && (want?.equals(b) || want?.equals(Buffer.from(b.toString('utf8'))))) continue;
    if (want) restored.push(p);
    if (b && !(await isSaved(repo, p, b))) unsaved.push(p);
  }
  if (unsaved.length && !opts.force)
    throw new UsageError(
      `these files have changes that are in no snapshot or commit, and would be lost:\n${unsaved.map((p) => `  ${p}`).join('\n')}\n` +
        `Save them first (${CLI} commit), or pass --force to lose them.`,
    );
  for (const p of restored) await writeFileEnsured(repo.path(p), wanted.get(p) as Buffer);
  for (const p of extra) await rm(repo.path(p));
  await writeFileEnsured(repo.path('agent.lock'), LOCK_HEADER + canonicalYaml(lock));
  ctx.log(
    `restored agent@${shortHash(hashValue(lock))}: ${restored.length} file${restored.length === 1 ? '' : 's'} written${extra.length ? `, ${extra.length} removed (${extra.join(', ')})` : ''}`,
  );
  const { built } = await buildWorking(repo).catch(() => ({ built: null }));
  const same = built?.lock.model.name === lock.model.name;
  ctx.log(ctx.c.dim(`  model ${lock.model.provider}/${lock.model.name}`));
  if (!same && built?.modelEnv && !lock.model.name.startsWith('$'))
    ctx.log(
      ctx.c.worse(
        `  your environment still says ${built.lock.model.name}: set ${built.modelEnv}=${lock.model.name} (in your shell, .env and where the app runs)`,
      ),
    );
  ctx.result({ hash: hashValue(lock), restored, removed: extra });
}

export async function rollbackCommand(repo: Repo, ctx: Ctx, opts: { force?: boolean } = {}): Promise<void> {
  const cur = await currentLock(repo);
  const index = await snapshotIndex(repo);
  const curHash = cur ? hashValue(cur) : null;
  const i = curHash ? index.map((e) => e.hash).lastIndexOf(curHash) : -1;
  const prev = i > 0 ? index[i - 1] : index.at(-2);
  if (!prev) throw new UsageError('there is no earlier snapshot to roll back to');
  if (!opts.force && curHash && (await buildWorking(repo)).built.hash !== curHash)
    ctx.log(
      ctx.c.dim(
        `you have edits since agent@${shortHash(curHash)}. To undo only those: ${CLI} checkout --force ${curHash.slice(7, 19)}`,
      ),
    );
  await checkoutCommand(repo, ctx, prev.hash, opts);
}
