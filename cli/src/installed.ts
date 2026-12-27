import { spawnSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { cp, lstat, readdir, readFile, readlink, symlink, unlink, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { hashText } from '@verctrl/core';
import { git, type Repo } from './repo.js';

/** The folders of the repo a clean checkout does not have, and a server cannot start without. */
const INSTALLED = ['node_modules', '.venv', 'venv'];

/**
 * A copy that shares its data on disk where the file system can (APFS, Btrfs, XFS), so it costs little. Never a
 * link: a start command such as `npm ci` empties the folder it finds.
 */
async function clone(from: string, to: string): Promise<void> {
  const args =
    process.platform === 'darwin'
      ? ['-cRp', from, to]
      : process.platform === 'linux'
        ? ['-a', '--reflink=auto', from, to]
        : null;
  if (args && spawnSync('cp', args, { stdio: 'ignore' }).status === 0) return;
  await cp(from, to, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
}

/** Absolute links into the working copy would run its code: point them at the checkout. */
async function redirectLinks(dir: string, root: string, top: string): Promise<void> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const name of entries) {
    const p = join(dir, name);
    if (name.startsWith('@')) await redirectLinks(p, root, top);
    if (!(await lstat(p)).isSymbolicLink()) continue;
    const target = await readlink(p);
    if (!isAbsolute(target) || !target.startsWith(root)) continue;
    await unlink(p);
    await symlink(target.replace(root, top), p, 'junction');
  }
}

/** A Python environment writes its own address, and that of projects installed with `-e`, into its files. */
async function redirectVenv(dir: string, root: string, top: string): Promise<void> {
  const files: string[] = [join(dir, 'pyvenv.cfg')];
  for (const bin of ['bin', 'Scripts'])
    for (const f of await readdir(join(dir, bin)).catch(() => [] as string[])) files.push(join(dir, bin, f));
  const libs = await readdir(join(dir, 'lib')).catch(() => [] as string[]);
  for (const site of [
    ...libs.map((l) => join(dir, 'lib', l, 'site-packages')),
    join(dir, 'Lib', 'site-packages'),
  ])
    for (const f of await readdir(site).catch(() => [] as string[]))
      if (/\.(pth|egg-link)$|^__editable__.*\.py$/.test(f)) files.push(join(site, f));
  for (const f of files) {
    const s = await lstat(f).catch(() => null);
    if (!s?.isFile() || s.size > 1_000_000) continue;
    const b = await readFile(f);
    if (b.includes(0) || !b.includes(root)) continue;
    await writeFile(f, b.toString('utf8').replaceAll(root, top));
  }
}

/**
 * Gives a clean checkout of the repository its own copy of the packages installed here, in every folder that has
 * them. Packages of the repository itself then come from the checkout. Returns what identifies the packages, for the
 * cache, or null when there are none.
 */
export async function copyInstalled(repo: Repo, top: string, commit: string): Promise<string | null> {
  const root = await git(repo.root, ['rev-parse', '--show-toplevel']);
  const tree = await git(repo.root, ['ls-tree', '-d', '-r', '-z', '--full-tree', '--name-only', commit]);
  const seen: string[] = [];
  for (const dir of ['', ...tree.split('\0').filter(Boolean)])
    for (const name of INSTALLED) {
      const from = join(root, dir, name);
      const to = join(top, dir, name);
      if (!existsSync(from) || existsSync(to)) continue;
      await clone(from, to);
      if (name === 'node_modules') await redirectLinks(to, root, top);
      else await redirectVenv(to, root, top);
      const state = await Promise.all(
        ['.package-lock.json', '.modules.yaml', '.yarn-state.yml', '.yarn-integrity'].map((f) =>
          readFile(join(from, f), 'utf8').catch(() => ''),
        ),
      );
      seen.push(`${dir}/${name}:${(await readdir(from)).length}:${hashText(state.join('\n'))}`);
    }
  return seen.length ? hashText(seen.join('\n')) : null;
}

/** An activated environment is found through PATH: the old version must find its own copy. */
export async function redirectedEnv(repo: Repo, top: string): Promise<Record<string, string>> {
  const root = await git(repo.root, ['rev-parse', '--show-toplevel']);
  const out: Record<string, string> = {};
  const move = (p: string) => (p === root || p.startsWith(`${root}/`) ? p.replace(root, top) : p);
  for (const k of ['VIRTUAL_ENV', 'PATH', 'PYTHONPATH', 'NODE_PATH']) {
    const v = process.env[k];
    if (v?.includes(root)) out[k] = v.split(delimiter).map(move).join(delimiter);
  }
  return out;
}
