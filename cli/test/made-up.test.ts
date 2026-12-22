import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cli, copyToTemp, EXAMPLES, gitInit } from './helpers.js';

// A developer whose agent is not live yet: no traces, only a description and rules.
describe('made-up customers in the CLI', () => {
  it('no traces: world build says how to start, then --made-up builds a world that eval rehearses', () => {
    const shop = join(EXAMPLES, 'shop-assistant');
    const dir = copyToTemp(
      shop,
      (p) =>
        !/node_modules|\/traces(\/|$)|\.verctrl\/(scenarios|blobs|cache|runs)/.test(p.slice(shop.length)),
    );
    rmSync(join(dir, 'world.lock'), { force: true });
    gitInit(dir);

    const none = cli(dir, ['world', 'build']);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('verctrl world build --made-up 100 --about');

    const built = cli(dir, [
      'world',
      'build',
      '--made-up',
      '60',
      '--about',
      'Answers questions about orders and returns for a small online shop.',
    ]);
    expect(built.code, built.stderr).toBe(0);
    expect(built.stdout).toMatch(/built world w-\d+.*: 60 scenarios/);
    expect(built.stdout).toContain('made-up customers');
    const scenarios = readFileSync(join(dir, '.verctrl', 'scenarios', 'scenarios.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { trace_id: string; targets_rule?: string });
    expect(scenarios.every((s) => s.trace_id.startsWith('made_up:'))).toBe(true);
    expect(new Set(scenarios.map((s) => s.targets_rule).filter(Boolean)).size).toBeGreaterThanOrEqual(5);

    expect(cli(dir, ['commit', '-m', 'baseline']).code).toBe(0);
    cpSync(join(dir, 'variants', 'after'), dir, { recursive: true });
    const ev = cli(dir, ['--json', 'eval', '--episodes', '60', '--noise', 'off']);
    const report = ev.json as { situations: string; counts: { worse: number; total: number } };
    expect(report.situations).toBe('made_up');
    expect(report.counts.total).toBe(60);
    expect(report.counts.worse).toBeGreaterThan(0);
    expect(existsSync(join(dir, '.verctrl', 'runs'))).toBe(true);
  }, 300_000);
});
