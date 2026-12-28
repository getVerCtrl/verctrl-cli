import { shortHash } from '@verctrl/core';
import { nothingCompared } from './build.js';
import type { Report } from './schema.js';

/** Blue for better, orange for worse (SPEC section 2). Respects NO_COLOR and non-TTY output. */
export function colours(enabled: boolean) {
  const wrap =
    (open: string, close = '\x1b[39m') =>
    (s: string | number) =>
      enabled ? `${open}${s}${close}` : String(s);
  return {
    better: wrap('\x1b[38;5;75m'),
    worse: wrap('\x1b[38;5;215m'),
    dim: wrap('\x1b[2m', '\x1b[22m'),
    bold: wrap('\x1b[1m', '\x1b[22m'),
  };
}

const pct = (x: number | null | undefined) =>
  x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`;

function gateWord(r: Report, c: ReturnType<typeof colours>): string {
  if (r.verdict.blocked) return c.worse('blocked');
  if (nothingCompared(r)) return c.worse('not enough tested');
  return `${c.better('pass')}${r.counts.worse ? c.worse(`, ${r.counts.worse} worse not blocking`) : ''}`;
}

export function renderTerminal(
  r: Report,
  opts: { color?: boolean; worseLimit?: number; cli?: string } = {},
): string {
  const c = colours(opts.color ?? false);
  const L: string[] = [];
  const pad = (s: string, n: number) => s.padEnd(n);
  L.push(`${c.bold('verCtrl rehearsal')}  ${c.dim(r.agent)}`);
  L.push(
    c.dim(
      `agent@${shortHash(r.candidate.lock)} vs agent@${shortHash(r.baseline.lock)}   world@${r.world.id}${r.world.calibration_error !== null ? `, calibration ${pct(r.world.calibration_error)}` : ', not calibrated'}`,
    ),
  );
  if (r.situations === 'made_up')
    L.push(c.dim('scenarios: made-up customers (synthetic, no recorded traces)'));
  if (r.simulated_models) L.push(c.dim('models: simulated fixture models (no provider calls)'));
  for (const l of r.limitations ?? []) L.push(c.worse(`limitation: ${l}`));
  if (r.forecast?.length) {
    L.push('');
    L.push(c.bold('break forecast'));
    for (const f of r.forecast.slice(0, 5))
      L.push(
        `  ${pad(f.rule_class, 22)}${f.level === 'high' ? c.worse(f.level) : f.level}  ${c.dim(`${pct(f.rate)} (${f.source})`)}`,
      );
  }
  L.push('');
  L.push(
    `${r.counts.total} episodes replayed in simulation${r.partial ? c.worse(`  PARTIAL: ${r.partial_reason ?? ''}`) : ''}`,
  );
  L.push(`${c.dim(pad('  same outcome', 19))}${r.counts.same}`);
  L.push(`${c.dim(pad('  better', 19))}${c.better(r.counts.better)}`);
  L.push(
    `${c.dim(pad('  worse', 19))}${c.worse(r.counts.worse)}${r.counts.low_confidence ? c.dim(`   ${r.counts.low_confidence} low confidence`) : ''}`,
  );
  if (r.counts.noisy) L.push(`${c.dim(pad('  noisy', 19))}${r.counts.noisy}`);
  if (r.counts.unverified) L.push(`${c.dim(pad('  unverified', 19))}${r.counts.unverified}`);
  if (r.counts.errors) L.push(`${c.dim(pad('  errors', 19))}${r.counts.errors}`);
  L.push(
    `${c.dim(pad('  noise', 19))}${r.noise.mode === 'off' ? c.worse('not checked against noise (--noise off)') : `${pct(r.noise.rate)} of ${r.noise.checked_scenarios} scenarios disagree run to run`}`,
  );
  const prov = Object.entries(r.provenance)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${pct(v)}`)
    .join(', ');
  if (prov) L.push(`${c.dim(pad('  tool answers', 19))}${prov}`);
  if (r.world_effect)
    L.push(
      `${c.dim(pad('  world effect', 19))}${r.world_effect.worse} worse, ${r.world_effect.better} better from the world change alone`,
    );

  const failing = r.verifiers.filter((v) => v.worse || v.better);
  if (failing.length) {
    L.push('');
    L.push(c.bold('rules'));
    for (const v of failing) {
      const tags = [
        v.kind,
        v.severity === 'warn' ? 'warn' : '',
        v.unreliable ? `unreliable, noise ${pct(v.noise_rate)}` : '',
      ]
        .filter(Boolean)
        .join(', ');
      L.push(
        `  ${pad(v.rule_id, 28)}${v.worse ? c.worse(`${v.worse} worse`) : ''}${v.worse && v.better ? ', ' : ''}${v.better ? c.better(`${v.better} better`) : ''}  ${c.dim(tags)}`,
      );
    }
  }

  const worse = r.episodes.filter((e) => e.classification === 'worse');
  if (worse.length) {
    L.push('');
    L.push(c.bold('worse'));
    for (const e of worse.slice(0, opts.worseLimit ?? 5)) {
      const first = e.after.find((t) => t.role === 'user')?.content ?? '';
      L.push(
        `  ${c.worse('✕')} ${e.scenario_id}  ${c.dim(e.rules_broken.join(', '))}${e.low_confidence ? c.dim('  (low confidence)') : ''}`,
      );
      L.push(`    ${c.dim('customer:')} ${first.slice(0, 100)}`);
      L.push(`    ${c.dim(e.what_happened.slice(0, 220))}`);
    }
    if (worse.length > (opts.worseLimit ?? 5))
      L.push(
        c.dim(
          `  … ${worse.length - (opts.worseLimit ?? 5)} more: ${opts.cli ?? 'verctrl'} show ${r.run_id} --worse`,
        ),
      );
  }

  L.push('');
  L.push(`gate (${r.verdict.gate}): ${gateWord(r, c)}`);
  for (const reason of r.verdict.reasons) L.push(c.dim(`  ${reason}`));
  L.push(
    c.dim(
      `cost $${r.cost.usd.toFixed(4)}   model calls ${r.cost.model_calls}, cached ${r.cost.cached_calls}${r.cost.unpriced_calls ? `, ${r.cost.unpriced_calls} unpriced` : ''}`,
    ),
  );
  return `${L.join('\n')}\n`;
}
