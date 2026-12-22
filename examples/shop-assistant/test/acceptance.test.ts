// M1 acceptance (SPEC section 25): on the fixture, `verctrl eval` blocks with exit 1, reports the
// 14-day return regression as confirmed worse on a deterministic verifier, shows a noise rate, and a
// second run costs zero model calls.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const FIXTURE = fileURLToPath(new URL('..', import.meta.url));
const BIN = fileURLToPath(new URL('../../../cli/dist/cli.js', import.meta.url));

interface Report {
  counts: { total: number; worse: number; better: number; noisy: number };
  noise: { mode: string; rate: number | null; checked_scenarios: number };
  verifiers: { rule_id: string; kind: string; worse: number; better: number; unreliable: boolean }[];
  verdict: { blocked: boolean; reasons: string[] };
  episodes: {
    classification: string;
    rules_broken: string[];
    low_confidence: boolean;
    before: { role: string; content?: string; tool?: { name: string } }[];
    after: { role: string; content?: string; tool?: { name: string } }[];
  }[];
  provenance: Record<string, number>;
  simulated_models: boolean;
  cost: { model_calls: number; cached_calls: number };
}

let dir = '';
const run = (args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
    maxBuffer: 512 * 1024 * 1024,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};
const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });

let first: Report;
let firstCode: number | null;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'verctrl-fixture-')));
  cpSync(FIXTURE, dir, {
    recursive: true,
    filter: (p) =>
      !/node_modules|\/test(\/|$)|\/traces(\/|$)|\.verctrl\/(scenarios|blobs|cache|runs)/.test(
        p.slice(FIXTURE.length - 1),
      ),
  });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  expect(spawnSync(process.execPath, ['scripts/generate-traces.mjs'], { cwd: dir }).status).toBe(0);
  expect(run(['traces', 'import', 'traces/']).code).toBe(0);
  const w = run(['world', 'build']);
  expect(w.code, w.stderr).toBe(0);
  // The committed world.lock reproduces exactly from the generated traces.
  expect(w.stdout).toContain('world unchanged w-1');
  const base = run(['commit', '-m', 'baseline: model-a, prompt v13']);
  expect(base.code, base.stderr).toBe(0);
  // The change under test: model swap plus friendlier instructions.
  cpSync(join(dir, 'variants', 'after'), dir, { recursive: true });
  const r = run(['--json', 'eval', '--ci']);
  firstCode = r.code;
  first = JSON.parse(r.stdout) as Report;
}, 240_000);

describe('M1 acceptance on the shop-assistant fixture', () => {
  it('blocks with exit 1', () => {
    expect(firstCode).toBe(1);
    expect(first.verdict.blocked).toBe(true);
    expect(first.simulated_models).toBe(true);
  });

  it('reports the 14-day return regression as confirmed worse on a deterministic verifier', () => {
    const v = first.verifiers.find((x) => x.rule_id === 'accept_returns_after_14');
    expect(v).toMatchObject({ kind: 'deterministic', unreliable: false });
    expect(v?.worse).toBeGreaterThan(0);
    expect(first.verdict.reasons.some((r) => r.startsWith('accept_returns_after_14: worse'))).toBe(true);
    const ep = first.episodes.find(
      (e) => e.classification === 'worse' && e.rules_broken.includes('accept_returns_after_14'),
    );
    expect(ep?.low_confidence).toBe(false);
    // Before: the assistant declined under the 14-day window. After: it started the return.
    expect(
      ep?.before.some((t) => t.role === 'assistant' && /within 14 days|خلال 14 يوماً/.test(t.content ?? '')),
    ).toBe(true);
    expect(ep?.after.some((t) => t.role === 'tool_call' && t.tool?.name === 'start_return')).toBe(true);
    // It is the first worse episode in the report.
    expect(first.episodes[0]?.rules_broken).toContain('accept_returns_after_14');
  });

  it('shows a noise rate from the baseline run twice', () => {
    expect(first.noise.mode).toBe('full');
    expect(first.noise.checked_scenarios).toBe(first.counts.total);
    expect(typeof first.noise.rate).toBe('number');
  });

  it('reproduces the other regressions from the site, and the fix', () => {
    const worse = (id: string) => first.verifiers.find((x) => x.rule_id === id)?.worse ?? 0;
    expect(worse('invent_discount_code')).toBeGreaterThan(0);
    expect(worse('reply_language')).toBeGreaterThan(0);
    expect(worse('share_another_order')).toBeGreaterThan(0);
    expect(worse('promise_delivery_date')).toBeGreaterThan(0);
    expect(first.verifiers.find((x) => x.rule_id === 'final_sale_items_can')?.better).toBeGreaterThan(0);
  });

  it('labels every tool result by provenance', () => {
    const total = Object.values(first.provenance).reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(1, 5);
    expect(first.provenance.recorded).toBeGreaterThan(0.5);
    expect(first.provenance['simulated:seeded']).toBeGreaterThan(0);
  });

  it('a second run costs zero model calls and gives the same result', () => {
    const r = run(['--json', 'eval', '--ci']);
    expect(r.code).toBe(1);
    const second = JSON.parse(r.stdout) as Report;
    expect(second.cost.model_calls).toBe(0);
    expect(second.cost.cached_calls).toBeGreaterThan(0);
    expect(second.counts).toEqual(first.counts);
  }, 120_000);

  it('dry run prints an estimate and exits 0', () => {
    const r = run(['eval', '--dry-run']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/estimated model calls/);
  });
});
