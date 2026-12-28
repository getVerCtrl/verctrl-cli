import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { detectFormat, importTraces } from '@verctrl/adapters';
import {
  type Config,
  canonicalYaml,
  type Episode,
  hashText,
  hashValue,
  type Scenario,
  sha256Hex,
  type Trace,
  type TraceFormat,
  WorldLock,
} from '@verctrl/core';
import { BudgetExceededError, fsCache, LlmClient, resolveModel } from '@verctrl/llm';
import { Redactor, redactTrace } from '@verctrl/redact';
import { buildScenario, madeUpScenarios } from '@verctrl/world';
import { parse } from 'yaml';
import type { Ctx } from '../context.js';
import { CLI } from '../name.js';
import {
  loadConfig,
  loadRules,
  type Repo,
  readJsonl,
  UsageError,
  writeFileEnsured,
  writeJsonl,
} from '../repo.js';
import { buildWorking } from './snapshot.js';

export const COUNTERPARTY_PROMPT_ID = 'verctrl-counterparty-v1';
const WORLD_HEADER =
  '# world.lock: written by verctrl, do not edit by hand. https://verctrl.com/docs/lockfiles\n';

export const paths = (repo: Repo) => ({
  traces: repo.path('.verctrl', 'scenarios', 'traces.jsonl'),
  tokens: repo.path('.verctrl', 'scenarios', 'tokens.jsonl'),
  incidents: repo.path('.verctrl', 'scenarios', 'incidents.jsonl'),
  scenarios: repo.path('.verctrl', 'scenarios', 'scenarios.jsonl'),
});

async function filesIn(p: string): Promise<string[]> {
  const s = await stat(p).catch(() => null);
  if (!s) throw new UsageError(`no such file or directory: ${p}`);
  if (s.isFile()) return [p];
  const out: string[] = [];
  for (const e of await readdir(p, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    out.push(...(e.isDirectory() ? await filesIn(join(p, e.name)) : [join(p, e.name)]));
  }
  return out.sort();
}

/** Looks like JSON but neither the whole text nor its first line is. */
function brokenJson(text: string): boolean {
  const body = text.replace(/^\ufeff/, '').trim();
  if (!/^[{[]/.test(body)) return false;
  return [body, body.split('\n', 1)[0] ?? ''].every((x) => {
    try {
      JSON.parse(x);
      return false;
    } catch {
      return true;
    }
  });
}

/** A secret kept on this machine, so an id made from a phone number cannot be turned back by trying numbers. */
async function idSalt(repo: Repo): Promise<string> {
  const p = repo.path('.verctrl', 'scenarios', 'id-salt');
  const known = await readFile(p, 'utf8').catch(() => '');
  if (known) return known;
  const salt = randomBytes(16).toString('hex');
  await writeFileEnsured(p, salt);
  return salt;
}

export async function tracesImport(
  repo: Repo,
  ctx: Ctx,
  target: string,
  opts: { format?: TraceFormat },
): Promise<void> {
  const files = await filesIn(resolve(target));
  const existing = new Map((await readJsonl<Trace>(paths(repo).traces)).map((t) => [t.id, t]));
  const tokens = new Map(
    (await readJsonl<{ trace: string; map: Record<string, string> }>(paths(repo).tokens)).map((t) => [
      t.trace,
      t,
    ]),
  );
  const masked: Record<string, number> = {};
  const warnings: string[] = [];
  let imported = 0;
  let salt = '';
  for (const f of files) {
    const text = await readFile(f, 'utf8');
    const format = opts.format ?? detectFormat(f, text);
    if (!format) {
      warnings.push(
        `${f}: ${brokenJson(text) ? 'not valid JSON' : 'format not recognised, pass --format otel, langfuse, langsmith or chat'}`,
      );
      continue;
    }
    const res = importTraces(text, format, f);
    warnings.push(...res.warnings.map((w) => `${f}: ${w}`));
    for (const raw of res.traces) {
      // Redaction runs before anything is stored (SPEC section 9). One redactor per trace keeps tokens stable within it.
      const { trace, redactor } = redactTrace(raw, new Redactor());
      // Masked, two customers' phone numbers are the same id and one chat would replace the other.
      if (trace.id !== raw.id) {
        salt ||= await idSalt(repo);
        trace.id = `${trace.source}:${sha256Hex(`${salt}:${raw.id}`).slice(0, 16)}`;
      }
      const map = redactor.tokenMap();
      for (const token of Object.keys(map)) {
        const kind = /^<([A-Z_]+)_\d+>$/.exec(token)?.[1] ?? 'OTHER';
        masked[kind] = (masked[kind] ?? 0) + 1;
      }
      existing.set(trace.id, trace);
      tokens.set(trace.id, { trace: trace.id, map });
      imported++;
    }
  }
  if (!imported)
    throw new UsageError(
      `nothing was imported from ${target}${warnings.length ? `:\n${warnings.slice(0, 10).join('\n')}` : ': no files there'}`,
    );
  await writeJsonl(paths(repo).traces, [...existing.values()]);
  await writeJsonl(paths(repo).tokens, [...tokens.values()]);
  ctx.log(
    `imported ${imported} trace${imported === 1 ? '' : 's'} from ${files.length} file${files.length === 1 ? '' : 's'} (${existing.size} stored, redacted)`,
  );
  const m = Object.entries(masked)
    .map(([k, v]) => `${v} ${k.toLowerCase()}`)
    .join(', ');
  ctx.log(`  masked: ${m || 'nothing found'}`);
  ctx.log(ctx.c.dim('  the token map stays in .verctrl/scenarios/tokens.jsonl on this machine'));
  for (const w of warnings.slice(0, 10)) ctx.log(ctx.c.worse(`  warning: ${w}`));
  if (warnings.length > 10) ctx.log(ctx.c.dim(`  … ${warnings.length - 10} more warnings`));
  ctx.result({ imported, stored: existing.size, masked, warnings });
}

export async function readWorldLock(repo: Repo): Promise<WorldLock | null> {
  const raw = await readFile(repo.path('world.lock'), 'utf8').catch(() => null);
  return raw ? WorldLock.parse(parse(raw)) : null;
}

export async function loadScenarios(repo: Repo): Promise<Scenario[]> {
  return readJsonl<Scenario>(paths(repo).scenarios);
}

export function twinKinds(repo: Repo, config: Config, toolNames: string[]) {
  return toolNames.map((name) => {
    const custom = ['ts', 'js', 'mjs']
      .map((e) => repo.path('.verctrl', 'twins', `${name}.${e}`))
      .find((p) => existsSync(p));
    const kind =
      config.world.twins[name] ?? (config.world.sandbox[name] ? 'sandbox' : custom ? 'custom' : 'replay');
    return { name, kind, custom };
  });
}

export async function worldBuild(
  repo: Repo,
  ctx: Ctx,
  opts: { madeUp?: number; about?: string; budget?: number } = {},
): Promise<void> {
  const config = await loadConfig(repo);
  const rules = await loadRules(repo);
  const traces = opts.madeUp ? [] : await readJsonl<Trace>(paths(repo).traces);
  const incidents = await readJsonl<Trace>(paths(repo).incidents);
  if (!opts.madeUp && !traces.length && !incidents.length)
    throw new UsageError(
      `no traces imported yet. Import production traces: ${CLI} traces import <file|dir>\n` +
        `Not live yet? Rehearse with made-up customers: ${CLI} world build --made-up 100 --about "what your agent does"`,
    );
  const scenarios: Scenario[] = [];
  let skipped = 0;
  if (opts.madeUp) scenarios.push(...(await madeUpWorld(repo, ctx, config, rules, opts)));
  for (const t of traces) {
    const s = buildScenario(t);
    if (s) scenarios.push(s);
    else skipped++;
  }
  for (const t of incidents) {
    const s = buildScenario(t, { incident: true });
    if (s) scenarios.push(s);
  }
  // No recorded chats here: made-up customers, or situations a teammate shared, cannot be rebuilt. Keep them.
  if (!opts.madeUp && !traces.length) {
    const rebuilt = new Set(scenarios.map((s) => s.id));
    scenarios.push(...(await loadScenarios(repo)).filter((s) => !rebuilt.has(s.id)));
  }
  scenarios.sort((a, b) => a.id.localeCompare(b.id));
  await writeJsonl(paths(repo).scenarios, scenarios);

  const { built } = await buildWorking(repo);
  const prev = await readWorldLock(repo);
  const twins = await Promise.all(
    twinKinds(
      repo,
      config,
      built.tools.map((t) => t.name),
    ).map(async (t) => ({
      name: t.name,
      kind: t.kind,
      ...(t.kind === 'custom' && t.custom ? { source: hashText(await readFile(t.custom, 'utf8')) } : {}),
      ...(t.kind === 'sandbox' ? { url: config.world.sandbox[t.name] } : {}),
      ...(t.kind === 'replay' ? { schema: built.lock.tools.find((x) => x.name === t.name)?.schema } : {}),
    })),
  );
  const cp = config.eval.counterparty;
  const body = {
    agent: config.agent,
    scenarios: {
      count: scenarios.length,
      from_incidents: scenarios.filter((s) => s.incident).length,
      index: hashValue(scenarios.map((s) => ({ id: s.id, h: hashValue(s) }))),
    },
    tool_twins: twins,
    counterparty: {
      kind: 'simulated' as const,
      prompt: hashText(COUNTERPARTY_PROMPT_ID),
      model: cp ? `${cp.provider}/${cp.name ?? (cp.name_env ? `$${cp.name_env}` : 'default')}` : 'none',
    },
    verifiers: { count: rules.rules.length, index: built.lock.evals.hash },
  };
  const unchanged =
    prev &&
    hashValue({ ...prev, built_on: '', world: '', parent: null, calibration: null }) ===
      hashValue({ ...body, built_on: '', version: 1, world: '', parent: null, calibration: null });
  const n = Number(/^w-(\d+)$/.exec(prev?.world ?? '')?.[1] ?? '0');
  const lock = WorldLock.parse({
    version: 1,
    world: unchanged ? prev.world : `w-${n + 1}`,
    parent: unchanged ? prev.parent : (prev?.world ?? null),
    ...(unchanged ? { built_on: prev.built_on } : { built_on: new Date().toISOString().slice(0, 10) }),
    ...body,
    calibration: unchanged
      ? prev.calibration
      : { calibrated_at: null, error: null, window_weeks: null, method: null },
  });
  await writeFileEnsured(repo.path('world.lock'), WORLD_HEADER + canonicalYaml(lock));
  ctx.log(
    `${unchanged ? 'world unchanged' : 'built world'} ${lock.world}${lock.parent && !unchanged ? ` (from ${lock.parent})` : ''}: ${scenarios.length} scenarios, ${lock.scenarios.from_incidents} from incidents${skipped ? `, ${skipped} traces skipped (no user message)` : ''}`,
  );
  ctx.log(`  twins: ${twins.map((t) => `${t.name} ${t.kind}`).join(', ') || 'no tools'}`);
  if (opts.madeUp)
    ctx.log(
      ctx.c.dim(
        '  made-up customers: written by a model from your description and rules, most of them to test one rule each. Reports say so. Import real traces when you have them.',
      ),
    );
  ctx.result({ world: lock, skipped });
}

export async function worldStatus(repo: Repo, ctx: Ctx): Promise<void> {
  const w = await readWorldLock(repo);
  if (!w) throw new UsageError(`no world.lock. Run \`${CLI} world build\`.`);
  const scenarios = await loadScenarios(repo);
  const intents: Record<string, number> = {};
  const langs: Record<string, number> = {};
  for (const s of scenarios) {
    intents[s.intent] = (intents[s.intent] ?? 0) + 1;
    langs[s.persona.language] = (langs[s.persona.language] ?? 0) + 1;
  }
  ctx.log(`world ${w.world}${w.parent ? ` (parent ${w.parent})` : ''}`);
  ctx.log(`  scenarios ${w.scenarios.count} (${w.scenarios.from_incidents} from incidents)`);
  ctx.log(
    `  intents ${Object.entries(intents)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')}`,
  );
  ctx.log(
    `  languages ${Object.entries(langs)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')}`,
  );
  ctx.log(`  twins ${w.tool_twins.map((t) => `${t.name} ${t.kind}`).join(', ')}`);
  ctx.log(
    `  calibration ${w.calibration.calibrated_at ? `${((w.calibration.error ?? 0) * 100).toFixed(1)}% on ${w.calibration.calibrated_at}` : 'not calibrated (calibration is a cloud feature)'}`,
  );
  ctx.result({ world: w, intents, languages: langs });
}

export async function incidentAdd(repo: Repo, ctx: Ctx, episodeId: string): Promise<void> {
  const runsDir = repo.path('.verctrl', 'runs');
  const runs = existsSync(runsDir) ? (await readdir(runsDir)).sort().reverse() : [];
  let found: Episode | undefined;
  for (const r of runs) {
    const eps = await readJsonl<Episode>(join(runsDir, r, 'episodes.jsonl'));
    found = eps.find((e) => e.id === episodeId || e.id.startsWith(episodeId));
    if (!found && eps.some((e) => e.scenario_id === episodeId)) {
      // Reports name the situation: take the new version's conversation in it, where the rule broke.
      const report = JSON.parse(await readFile(join(runsDir, r, 'report.json'), 'utf8')) as {
        candidate: { lock: string };
      };
      const mine = eps.filter((e) => e.scenario_id === episodeId);
      found = mine.find((e) => e.snapshot === report.candidate.lock) ?? mine[0];
    }
    if (found) break;
  }
  if (!found)
    throw new UsageError(
      `no episode or situation ${episodeId} in .verctrl/runs. ${CLI} show --worse lists the ones that broke`,
    );
  const trace: Trace = {
    id: `incident:${found.id}`,
    source: 'chat',
    turns: found.transcript.map((t) => ({
      role: t.role,
      ...(t.content !== undefined ? { content: t.content } : {}),
      ...(t.tool
        ? { tool: { name: t.tool.name, call_id: t.tool.call_id, args: t.tool.args, result: t.tool.result } }
        : {}),
    })),
    metadata: { from_episode: found.id, scenario: found.scenario_id },
  };
  const all = (await readJsonl<Trace>(paths(repo).incidents)).filter((t) => t.id !== trace.id);
  await writeJsonl(paths(repo).incidents, [...all, trace]);
  ctx.log(
    `episode ${found.id} is now a permanent scenario. Run \`${CLI} world build\` to add it to the world.`,
  );
  ctx.result({ incident: trace.id });
}

/**
 * Made-up customers for an agent with no production traces yet (the developer cold start). Written by
 * the counterparty model from the description, the rules and the tools; most test one rule each.
 */
async function madeUpWorld(
  repo: Repo,
  ctx: Ctx,
  config: Awaited<ReturnType<typeof loadConfig>>,
  rules: Awaited<ReturnType<typeof loadRules>>,
  opts: { madeUp?: number; about?: string; budget?: number },
): Promise<Scenario[]> {
  const count = Math.max(1, Math.min(1000, Math.floor(opts.madeUp ?? 100)));
  const { built } = await buildWorking(repo);
  const about = opts.about?.trim() || built.system.slice(0, 600).trim();
  if (!about)
    throw new UsageError(
      'say what your agent does: --about "Answers questions about orders for an online shop"',
    );
  if (!rules.rules.length)
    throw new UsageError(
      `add rules first, so the made-up customers can test them: ${CLI} rules add "Never promise a delivery date"`,
    );
  let m: ReturnType<typeof resolveModel>;
  try {
    m = resolveModel(config.eval.counterparty, 'counterparty', built.lock.model.provider, process.env, {
      model: built.lock.model.name,
      ...(built.baseUrl ? { base_url: built.baseUrl } : {}),
    });
  } catch (e) {
    throw new UsageError(`made-up customers need a model. ${e instanceof Error ? e.message : String(e)}`);
  }
  if (m.provider === 'fixture') {
    const { loadFixtureModels } = await import('./eval.js');
    await loadFixtureModels(repo);
  }
  const client = new LlmClient({
    assumePrices: true,
    guardHosts: true,
    cache: fsCache(repo.path('.verctrl', 'cache', 'llm')),
    budgetUsd: opts.budget ?? Math.min(2, config.eval.budget_usd),
  });
  ctx.log(`writing ${count} made-up customers with ${m.provider}/${m.model}…`);
  try {
    const out = await madeUpScenarios({
      description: about,
      rules: rules.rules.map((r) => r.text),
      tools: built.tools,
      count,
      llm: {
        client,
        model: { provider: m.provider, model: m.model, ...(m.base_url ? { base_url: m.base_url } : {}) },
      },
    });
    ctx.log(ctx.c.dim(`  cost $${client.stats.cost_usd.toFixed(4)}`));
    return out;
  } catch (e) {
    if (e instanceof BudgetExceededError)
      throw new UsageError(
        `writing made-up customers would cost more than the budget; raise it with --budget`,
      );
    throw e;
  }
}
