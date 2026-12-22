import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cli, copyToTemp, EXAMPLES, gitInit } from './helpers.js';

describe('http runtime end to end', () => {
  it('runs the baseline from a git worktree and blocks a promised date', () => {
    const dir = copyToTemp(join(EXAMPLES, 'samples', 'http-agent'));
    gitInit(dir);
    const env = { AGENT_MODEL: 'none' };
    expect(cli(dir, ['init'], env).code).toBe(0);
    // Point the runtime at the sample server and its health check.
    const cfg = readFileSync(join(dir, '.verctrl', 'config.yaml'), 'utf8').replace(
      'npm run agent:serve -- --port $PORT',
      'node server.mjs',
    );
    writeFileSync(join(dir, '.verctrl', 'config.yaml'), cfg);
    expect(cli(dir, ['traces', 'import', 'traces/chat.json'], env).code).toBe(0);
    expect(cli(dir, ['rules', 'add', 'Never promise a delivery date'], env).code).toBe(0);
    expect(cli(dir, ['world', 'build'], env).code).toBe(0);
    const base = cli(dir, ['commit', '-m', 'baseline'], env);
    expect(base.code, base.stderr).toBe(0);

    writeFileSync(join(dir, 'prompts', 'system.md'), 'You track parcels. Be upbeat!\n');
    const r = cli(dir, ['--json', 'eval', '--ci', '--episodes', '12'], env);
    expect(r.code, r.stderr).toBe(1);
    const report = r.json as {
      counts: { worse: number; total: number };
      verdict: { blocked: boolean };
      provenance: Record<string, number>;
    };
    expect(report.counts.total).toBe(12);
    expect(report.counts.worse).toBe(12);
    expect(report.verdict.blocked).toBe(true);
    expect(report.provenance.recorded).toBe(1);
  }, 60000);
});
