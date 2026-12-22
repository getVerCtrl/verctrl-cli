import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const bin = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const pkg = (await import('../package.json', { with: { type: 'json' } })).default as { version: string };

describe('verctrl binary', () => {
  it('is built', () => expect(existsSync(bin)).toBe(true));

  it('prints its version with --version', () => {
    expect(execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8' }).trim()).toBe(pkg.version);
  });

  it('supports --json on version', () => {
    const out = execFileSync(process.execPath, [bin, '--json', 'version'], { encoding: 'utf8' });
    expect(JSON.parse(out)).toEqual({ version: pkg.version });
  });

  it('exits 2 on a usage error', () => {
    const r = spawnSync(process.execPath, [bin, 'no-such-command'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
  });
});
