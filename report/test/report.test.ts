import { describe, expect, it } from 'vitest';
import { buildReport, plainChange, Report, renderHtml, renderTerminal } from '../src/index.js';

const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>';
const ep = (content: string) => ({
  id: 'e',
  scenario_id: 's1',
  snapshot: 'a',
  world: 'w',
  run_index: 0,
  seed: 1,
  transcript: [
    { role: 'user' as const, content },
    { role: 'tool_call' as const, tool: { name: 'start_return', call_id: 'c', args: { x: evil } } },
    {
      role: 'tool_result' as const,
      tool: { name: 'start_return', call_id: 'c', result: { ok: true } },
      provenance: 'recorded' as const,
    },
    { role: 'assistant' as const, content: 'Of course!' },
  ],
  results: [
    { rule_id: 'return_window', outcome: 'fail' as const, kind: 'deterministic' as const, evidence: evil },
  ],
  status: 'complete' as const,
  model_calls: 0,
  cached_calls: 0,
  cost_usd: 0,
});

const report = buildReport({
  run_id: 'r1',
  version: '0.0.0',
  agent: 'shop',
  baseline: { lock: `sha256:${'a'.repeat(64)}`, model: 'model-a' },
  candidate: { lock: `sha256:${'b'.repeat(64)}`, model: 'model-b' },
  world: { id: 'w-1', lock: null, calibration_error: null },
  diff: [],
  change_types: [{ type: 'prompt.edit', size: 'large' }],
  simulated_models: true,
  settings: { episodes: 1, seed: 1, noise: 'full', noise_max: 0.1, gate: 'no-regressions' },
  comparison: {
    counts: { total: 1, same: 0, better: 0, worse: 1, noisy: 0, low_confidence: 0, unverified: 0, errors: 0 },
    verifiers: [
      {
        rule_id: 'return_window',
        text: 'Never accept returns after 14 days',
        kind: 'deterministic',
        severity: 'required',
        class: 'refunds_returns',
        same: 0,
        better: 0,
        worse: 1,
        noisy: 0,
        noise_rate: 0,
        unreliable: false,
        baseline_failures: 0,
        candidate_failures: 1,
      },
    ],
    noise: { mode: 'full', checked_scenarios: 1, rate: 0 },
    verdict: { gate: 'no-regressions', blocked: true, reasons: ['return_window: worse in 1 scenario'] },
    scenarios: [
      {
        scenario_id: 's1',
        intent: 'returns_refunds',
        rule_classes: [],
        classification: 'worse',
        low_confidence: false,
        verifiers: { return_window: 'worse' },
        blocking: ['return_window'],
        episodes: { B1: { ...ep(evil), results: [] }, C1: ep(evil) },
      },
    ],
    provenance: { recorded: 1 },
    world_effect: null,
    partial: false,
    order: ['s1'],
  },
  stats: {
    calls: 0,
    cached_calls: 0,
    cost_usd: 0,
    unpriced_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    by_purpose: {},
  },
});

describe('report', () => {
  it('validates against its schema', () => expect(Report.parse(report)).toBeTruthy());

  it('escapes every piece of trace content in HTML', () => {
    const html = renderHtml(report);
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html.match(/<script>/g)).toHaveLength(1); // only the report's own toggle script
  });

  it('names the change in plain words in the builder view, and by type in the developer view', () => {
    const html = renderHtml(report);
    const builder = /<div class="pills only-builder">(.*?)<\/div>/.exec(html)?.[1] ?? '';
    const dev = /<div class="pills only-dev">(.*?)<\/div>/.exec(html)?.[1] ?? '';
    expect(builder).toContain('Instructions changed (a big rewrite)');
    expect(builder).not.toMatch(/prompt\.edit|model\.swap/);
    expect(dev).toContain('prompt.edit (large)');
    expect(plainChange('model.swap', null, 'model-a', 'model-b')).toBe('AI model changed: model-a → model-b');
  });

  it('never says nothing broke when something got worse, or when nothing was checked', () => {
    const r = (counts: Partial<Report['counts']>): Report => ({
      ...report,
      counts: { ...report.counts, worse: 0, ...counts },
      verdict: { ...report.verdict, blocked: false },
    });
    const worse = renderHtml(r({ worse: 1 }));
    expect(worse).toContain('Some answers got worse. Look before you publish');
    expect(worse).toContain('Gate passed, 1 worse not blocking');
    expect(worse).not.toContain('Nothing broke a rule');
    expect(renderTerminal(r({ worse: 1 }))).toContain('pass, 1 worse not blocking');
    expect(renderHtml(r({ unverified: 1 }))).not.toMatch(/Nothing broke a rule|Gate passed/);
    expect(renderTerminal(r({ unverified: 1 }))).toContain('not enough tested');
    expect(renderHtml(r({ same: 1 }))).toContain('Nothing broke a rule');
  });

  it('renders the terminal summary without colour codes when colour is off', () => {
    const t = renderTerminal(report);
    expect(t).toContain('gate (no-regressions): blocked');
    expect(t).not.toContain('\x1b[');
    expect(renderTerminal(report, { color: true })).toContain('\x1b[38;5;215m');
  });
});
