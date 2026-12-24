import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cli, copyToTemp, EXAMPLES } from './helpers.js';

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

describe('mistakes are refused, never turned into a pass (D111)', () => {
  const dir = copyToTemp(`${EXAMPLES}shop-assistant`, (p) => !p.includes('node_modules'));

  it.each([
    ['eval', '--episodes', 'abc'],
    ['eval', '--episodes', '0'],
    ['eval', '--episodes', '-5'],
    ['eval', '--episodes', '2.5'],
    ['eval', '--episodes', ''],
    ['eval', '--concurrency', '0'],
    ['eval', '--budget', 'lots'],
    ['eval', '--seed', 'x'],
    ['world', 'build', '--made-up', 'many'],
    ['rules', 'test', '-n', 'abc'],
  ])('%s %s %s "%s"', (...args) => {
    const r = cli(dir, args);
    expect(r.code, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toMatch(/whole number|amount above 0/);
  });

  it('a second rule with the same --id is refused', () => {
    const add = (text: string) => cli(dir, ['rules', 'add', text, '--id', 'my_rule']);
    expect(add('Never accept returns after 21 days').code).toBe(0);
    const again = add('Never accept returns after 28 days');
    expect(again.code).toBe(2);
    expect(again.stderr + again.stdout).toMatch(/already exists/);
  });

  it('explain answers about the world that is there, not about any number', () => {
    expect(cli(dir, ['explain', 'w-1']).stdout).toContain('World w-1');
    const r = cli(dir, ['explain', 'w-99']);
    expect(r.code).toBe(2);
    expect(r.stderr + r.stdout).toMatch(/no world w-99/);
  });
});
