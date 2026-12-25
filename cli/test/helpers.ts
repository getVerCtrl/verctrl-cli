import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BIN = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
export const EXAMPLES = fileURLToPath(new URL('../../examples/', import.meta.url));

export function cli(cwd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    // Without the branch names of the CI job these tests run in.
    env: { ...process.env, GITHUB_BASE_REF: '', CI_DEFAULT_BRANCH: '', NO_COLOR: '1', ...env },
    maxBuffer: 256 * 1024 * 1024,
  });
  let json: unknown = null;
  if (args.includes('--json')) {
    try {
      json = JSON.parse(r.stdout);
    } catch {
      json = null;
    }
  }
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr, json };
}

export function copyToTemp(src: string, filter?: (p: string) => boolean): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'verctrl-test-')));
  cpSync(src, dir, { recursive: true, ...(filter ? { filter } : {}) });
  return dir;
}

export function sh(dir: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

export function gitInit(dir: string, branch = 'main') {
  for (const args of [
    ['init', '-q', '-b', branch],
    ['config', 'user.email', 'test@example.com'],
    ['config', 'user.name', 'test'],
    ['add', '-A'],
    ['commit', '-q', '-m', 'initial'],
  ]) {
    spawnSync('git', args, { cwd: dir });
  }
}
