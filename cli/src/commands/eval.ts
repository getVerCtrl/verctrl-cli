import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  type AgentLock,
  type Config,
  changeTypes,
  ExitCode,
  editSize,
  type GateMode,
  hashValue,
  type Provider,
  structuralDiff,
} from '@verctrl/core';
import {
  fsCache,
  hasCredentials,
  keyHelp,
  LlmClient,
  PROVIDER_HOSTS,
  priceFor,
  registerScriptedModel,
  resolveModel,
  type ScriptedModel,
} from '@verctrl/llm';
import { buildReport, type Report, renderHtml, renderTerminal } from '@verctrl/report';
import { BuiltinAgent, type Comparison, HttpAgent, runComparison, type Side } from '@verctrl/sim';
import {
  installNetworkPolicy,
  isMadeUp,
  madeUpStratum,
  sampleScenarios,
  TwinHost,
  type WorldOptions,
} from '@verctrl/world';
import type { Ctx } from '../context.js';
import {
  git,
  loadConfig,
  loadRules,
  type Repo,
  readJsonl,
  UsageError,
  writeFileEnsured,
  writeJsonl,
} from '../repo.js';
import {
  type BuiltSnapshot,
  blobSource,
  buildSnapshot,
  configAt,
  findSnapshot,
  resolveSource,
  type SnapshotSource,
  workingTree,
} from '../snapshot.js';
import { VERSION } from '../version.js';
import { currentLock } from './snapshot.js';
import { loadScenarios, readWorldLock, twinKinds } from './world.js';

export interface EvalOptions {
  baseline?: string;
  episodes?: number;
  seed?: number;
  noise?: 'full' | 'sample' | 'off';
  gate?: GateMode;
  dryRun?: boolean;
  ci?: boolean;
  budget?: number;
  concurrency?: number;
  /** Fetch the break forecast first (needs login): high-risk scenarios run first, and it heads the report. */
  forecast?: boolean;
}

/** Loads the simulated fixture models when a side uses provider `fixture` (demos and tests only). */
export async function loadFixtureModels(repo: Repo) {
  const p = repo.path('.verctrl', 'fixture-models.mjs');
  if (!existsSync(p))
    throw new UsageError('provider "fixture" needs .verctrl/fixture-models.mjs (the simulated demo models)');
  const mod = (await import(pathToFileURL(p).href)) as { default?: Record<string, ScriptedModel> };
  for (const [name, fn] of Object.entries(mod.default ?? {})) registerScriptedModel(name, fn);
}

/** A port nothing else uses, chosen by the system. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** The branch this change goes to, when CI says so (the check action sets VERCTRL_DEFAULT_BRANCH). */
const BASE_BRANCH_ENV = [
  'GITHUB_BASE_REF',
  'CI_MERGE_REQUEST_TARGET_BRANCH_NAME',
  'VERCTRL_DEFAULT_BRANCH',
  'CI_DEFAULT_BRANCH',
];

/**
 * The commit this work branched off. Never a silent HEAD: in CI that is the change itself, and a change
 * compared with itself always passes.
 */
async function mergeBase(repo: Repo): Promise<string> {
  const named = BASE_BRANCH_ENV.map((k) => process.env[k]).find(Boolean);
  const candidates = named
    ? [`origin/${named}`, named]
    : ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
  for (const b of candidates) {
    if (!(await git(repo.root, ['rev-parse', '--verify', '--quiet', `${b}^{commit}`]).catch(() => '')))
      continue;
    const base = await git(repo.root, ['merge-base', 'HEAD', b]).catch(() => '');
    if (base) return base;
    throw new UsageError(
      `no common commit with ${b} in this clone. Fetch the full history (fetch-depth: 0 in actions/checkout, GIT_DEPTH: 0 in GitLab), or pass --baseline <ref|hash>`,
    );
  }
  throw new UsageError(
    named
      ? `the base branch ${named} is not in this clone: git fetch origin ${named}, or pass --baseline <ref|hash>`
      : 'cannot tell which branch to compare with. Pass --baseline <branch>, for example --baseline develop, or --baseline HEAD for your uncommitted changes',
  );
}

/**
 * On the target branch itself (CI after a merge) the common commit is the change: what came before it is the
 * commit it was added to. Uncommitted work is compared with the last commit, as everywhere else.
 */
async function beforeMerge(repo: Repo, base: string): Promise<string> {
  const run = (...args: string[]) => git(repo.root, args).catch(() => '');
  if (base !== (await run('rev-parse', 'HEAD'))) return base;
  if (await run('status', '--porcelain', '--untracked-files=no')) return base;
  const parent = await run('rev-parse', '--verify', '--quiet', 'HEAD^1');
  if (!parent && (await run('rev-parse', '--is-shallow-repository')) === 'true')
    throw new UsageError(
      'the commit before this one is not in this clone. Fetch the full history (fetch-depth: 0 in actions/checkout, GIT_DEPTH: 0 in GitLab), or pass --baseline <ref|hash>',
    );
  return parent && (await run('ls-tree', '--name-only', parent, 'agent.lock')) ? parent : base;
}

async function defaultBaseline(
  repo: Repo,
  ci: boolean,
): Promise<{ ref: string; source: SnapshotSource; lock: AgentLock | null }> {
  if (repo.git && (await git(repo.root, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => ''))) {
    const common = await mergeBase(repo);
    const ref = ci ? await beforeMerge(repo, common) : common;
    return { ref, ...(await resolveSource(repo, ref)) };
  }
  const committed = await currentLock(repo);
  if (committed) {
    const m = await findSnapshot(repo, hashValue(committed));
    if (m) return { ref: hashValue(committed), source: blobSource(repo, m), lock: m.lock };
  }
  throw new UsageError(
    'no baseline: commit a snapshot first (verctrl commit -m "baseline"), or pass --baseline <ref|hash>',
  );
}

export async function evalCommand(repo: Repo, ctx: Ctx, opts: EvalOptions): Promise<void> {
  const config = await loadConfig(repo);
  const rules = await loadRules(repo);
  if (!rules.rules.length)
    throw new UsageError(
      'no rules to check against. Add one: verctrl rules add "Never promise a delivery date"',
    );
  const world = await readWorldLock(repo);
  const allScenarios = await loadScenarios(repo);
  if (!world || !allScenarios.length)
    throw new UsageError('no world yet: verctrl traces import <file|dir> && verctrl world build');

  const candidate = await buildSnapshot(workingTree(repo), config, rules, await currentLock(repo));
  const base = opts.baseline
    ? { ref: opts.baseline, ...(await resolveSource(repo, opts.baseline)) }
    : await defaultBaseline(repo, !!opts.ci);
  const baseConfig = await configAt(base.source, config);
  const baseline = await buildSnapshot(base.source, baseConfig, rules, base.lock);
  const baselineHash = base.lock ? hashValue(base.lock) : baseline.hash;

  const seed = opts.seed ?? 42;
  const episodes = opts.episodes ?? config.eval.episodes;
  const noise = opts.noise ?? config.eval.noise;
  const gate = opts.gate ?? config.eval.gate;
  // Made-up customers are sampled by the rule each one tests, so a short run still tests every rule.
  const madeUp = allScenarios.every(isMadeUp);
  const scenarios = sampleScenarios(allScenarios, episodes, seed, madeUp ? madeUpStratum : undefined);
  // A gate that tested nothing must never say pass.
  if (!scenarios.length)
    throw new UsageError('no scenarios to rehearse. Check eval.episodes in .verctrl/config.yaml.');

  const providers = new Set<Provider>([baseline.lock.model.provider, candidate.lock.model.provider]);
  if (providers.has('fixture')) await loadFixtureModels(repo);
  const agentProvider = candidate.lock.model.provider;
  const role = (ref: Config['eval']['judge'], r: 'judge' | 'counterparty' | 'generated_twin') => {
    try {
      return resolveModel(ref, r, agentProvider);
    } catch {
      return undefined;
    }
  };
  const limitations: string[] = [];
  const usable = <T extends { provider: Provider; model: string }>(
    m: T | undefined,
    what: string,
    without: string,
  ): T | undefined => {
    if (!m) {
      limitations.push(`no model for the ${what}: ${without}`);
      return undefined;
    }
    if (!hasCredentials(m.provider)) {
      limitations.push(
        `no credentials for ${m.provider} (${what}, ${m.model}; ${keyHelp(m.provider)}): ${without}`,
      );
      return undefined;
    }
    return m;
  };
  const hasJudgeRules = rules.rules.some((r) => r.kind === 'judge');
  const judge = hasJudgeRules
    ? usable(role(config.eval.judge, 'judge'), 'judge', 'judge rules are reported as not applicable')
    : undefined;
  const counterparty = usable(
    role(config.eval.counterparty, 'counterparty'),
    'customer simulator',
    'conversations end where the agent leaves the recorded path',
  );
  const generated = config.world.generated_fallback
    ? usable(
        role(config.eval.counterparty, 'generated_twin'),
        'generated tool results',
        'tool calls nothing else can answer make the episode unverified',
      )
    : undefined;
  if (!hasCredentials(candidate.lock.model.provider) && config.runtime.kind !== 'http') {
    throw new UsageError(
      `no credentials for ${candidate.lock.model.provider}, which runs the agent itself: ${keyHelp(candidate.lock.model.provider)}.`,
    );
  }
  for (const r of [judge, counterparty, generated]) if (r) providers.add(r.provider);

  for (const l of limitations) ctx.log(ctx.c.worse(`warning: ${l}`));
  if (opts.dryRun)
    return dryRun(ctx, {
      scenarios,
      config,
      candidate,
      baseline,
      noise,
      rules: rules.rules,
      judge,
      counterparty,
      episodes,
    });

  const llm = new LlmClient({
    cache: fsCache(repo.path('.verctrl', 'cache', 'llm')),
    budgetUsd: opts.budget ?? config.eval.budget_usd,
  });
  // The budget counts dollars, so it cannot stop a model whose price is unknown.
  const paid = [judge, counterparty, generated].map((m) => m && ([m.provider, m.model] as const));
  if (config.runtime.kind !== 'http')
    for (const { lock } of [baseline, candidate]) paid.push([lock.model.provider, lock.model.name]);
  const unpriced = [
    ...new Set(paid.flatMap((m) => (m && m[0] !== 'fixture' && !priceFor(m[0], m[1]) ? [m.join('/')] : []))),
  ];
  if (unpriced.length && llm.mode === 'live') {
    const why = `no price is known for ${unpriced.join(', ')}, so the budget of $${opts.budget ?? config.eval.budget_usd} cannot stop it`;
    const how = `set VERCTRL_PRICES='${JSON.stringify(Object.fromEntries(unpriced.map((m) => [m, { input: 1, output: 4 }])))}' with its prices per million tokens (0 for a model you run yourself)`;
    // A cap asked for on the command line is a promise; the default one is a precaution.
    if (opts.ci && opts.budget !== undefined) throw new UsageError(`${why}: ${how}`);
    limitations.push(why);
    ctx.log(ctx.c.worse(`warning: ${why}. To count it, ${how}.`));
  }
  const episodeCache = fsCache(repo.path('.verctrl', 'cache', 'episodes'));

  // Twins: hand-written ones run in an isolated process.
  const kinds = twinKinds(
    repo,
    config,
    candidate.tools.map((t) => t.name),
  );
  const custom = kinds.filter((k) => k.custom && (k.kind === 'custom' || k.kind === 'replay'));
  const host = custom.length
    ? await TwinHost.start(custom.map((k) => ({ tool: k.name, file: k.custom as string })))
    : undefined;
  const worldOptions: WorldOptions = {
    twins: Object.fromEntries(
      kinds.filter((k) => config.world.twins[k.name] || k.kind === 'sandbox').map((k) => [k.name, k.kind]),
    ),
    sandbox: config.world.sandbox,
    generated_fallback: config.world.generated_fallback,
    ...(host ? { host } : {}),
    llm,
    ...(generated
      ? {
          generatedModel: {
            provider: generated.provider,
            model: generated.model,
            ...(generated.base_url ? { base_url: generated.base_url } : {}),
          },
        }
      : {}),
    today: world.built_on ?? new Date().toISOString().slice(0, 10),
    toolSchemas: Object.fromEntries(candidate.tools.map((t) => [t.name, t.input_schema])),
  };

  // Default-deny network: model providers, declared sandboxes, and localhost for an http agent.
  const hosts = [...providers].flatMap((p) => PROVIDER_HOSTS[p] ?? []);
  for (const m of [config.components.model.base_url, judge?.base_url, counterparty?.base_url])
    if (m) hosts.push(new URL(m).hostname);
  const restoreNetwork = installNetworkPolicy({
    hosts,
    urls: Object.values(config.world.sandbox),
    localhost: config.runtime.kind === 'http',
  });

  const cleanup: (() => Promise<void>)[] = [];
  try {
    const side = async (
      snap: BuiltSnapshot,
      id: string,
      which: 'baseline' | 'candidate',
      cfg: Config,
    ): Promise<Side> => {
      if (cfg.runtime.kind === 'http') {
        let cwd = repo.root;
        // The server's own code is not in agent.lock: the baseline is cached by its git tree, the candidate never.
        let version: string | null = null;
        if (which === 'baseline') {
          const { commit } = base.source;
          if (!commit)
            throw new UsageError(
              'the http runtime starts the old version of your server from git: pass a git ref as --baseline, not a snapshot',
            );
          const top = await mkdtemp(join(tmpdir(), 'verctrl-baseline-'));
          await rm(top, { recursive: true, force: true });
          await git(repo.root, ['worktree', 'add', '--detach', top, commit]);
          cleanup.push(async () => {
            await git(repo.root, ['worktree', 'remove', '--force', top]).catch(() => undefined);
          });
          const folder = await git(repo.root, ['rev-parse', '--show-prefix']);
          cwd = join(top, folder);
          const tree = await git(repo.root, ['rev-parse', `${commit}^{tree}`]);
          version = hashValue({ tree, folder, runtime: cfg.runtime });
        }
        const port = await freePort();
        const agent = new HttpAgent({
          start: cfg.runtime.start ?? '',
          turn_url: cfg.runtime.turn_url ?? '',
          ...(cfg.runtime.health_url ? { health_url: cfg.runtime.health_url } : {}),
          tools: cfg.runtime.tools,
          cwd,
          port,
          tool_defs: snap.tools,
        });
        await agent.start();
        cleanup.push(() => agent.stop());
        return { id, agent, version };
      }
      const m = resolveModel(cfg.components.model, 'agent', snap.lock.model.provider);
      return {
        id,
        ...(m.base_url ? { version: m.base_url } : {}),
        agent: new BuiltinAgent(
          {
            provider: snap.lock.model.provider,
            model: snap.lock.model.name.startsWith('$') ? m.model : snap.lock.model.name,
            ...(m.base_url ? { base_url: m.base_url } : {}),
            params: snap.lock.model.params,
            system: snap.system,
            tools: snap.tools,
          },
          llm,
        ),
      };
    };

    const baselineSide = await side(baseline, baselineHash, 'baseline', baseConfig);
    const candidateSide = await side(candidate, candidate.hash, 'candidate', config);

    const promptA0 = Object.entries(baseline.files)
      .filter(([p]) => baseline.lock.prompt.files.some((f) => f.path === p))
      .map(([, c]) => c)
      .join('\n');
    const promptB0 = Object.entries(candidate.files)
      .filter(([p]) => candidate.lock.prompt.files.some((f) => f.path === p))
      .map(([, c]) => c)
      .join('\n');
    const changesNow = changeTypes(baseline.lock, candidate.lock, { prompt: editSize(promptA0, promptB0) });
    let forecastItems:
      | { rule_class: string; rate: number; level: 'high' | 'medium' | 'low'; source: string }[]
      | null = null;
    if (opts.forecast && changesNow.length) {
      restoreNetwork();
      try {
        const { fetchForecast } = await import('./cloud.js');
        forecastItems = (await fetchForecast(changesNow)).items;
      } finally {
        installNetworkPolicy({
          hosts,
          urls: Object.values(config.world.sandbox),
          localhost: config.runtime.kind === 'http',
        });
      }
    }
    const rate = new Map((forecastItems ?? []).map((i) => [i.rule_class, i.rate]));
    const isTty = !opts.ci && process.stderr.isTTY && !ctx.json;
    if (!ctx.json)
      ctx.log(
        ctx.c.dim(
          `rehearsing agent@${candidate.hash.slice(7, 12)} against agent@${baselineHash.slice(7, 12)} on ${scenarios.length} scenarios in ${world.world}…`,
        ),
      );
    const cmp: Comparison = await runComparison({
      baseline: baselineSide,
      candidate: candidateSide,
      world: { id: world.world, options: worldOptions },
      scenarios,
      rules: rules.rules,
      noise,
      noise_max: config.eval.noise_max,
      gate,
      seed,
      concurrency: opts.concurrency ?? config.eval.concurrency,
      timeout_ms: config.eval.timeout_s * 1000,
      max_turns: config.eval.max_turns,
      llm,
      ...(counterparty
        ? {
            counterpartyModel: {
              provider: counterparty.provider,
              model: counterparty.model,
              ...(counterparty.base_url ? { base_url: counterparty.base_url } : {}),
            },
          }
        : {}),
      verify: {
        knowledge: `${candidate.system}\n${candidate.knowledge}`,
        ...(judge
          ? {
              llm: {
                client: llm,
                model: {
                  provider: judge.provider,
                  model: judge.model,
                  ...(judge.base_url ? { base_url: judge.base_url } : {}),
                },
              },
            }
          : {}),
      },
      episodeCache,
      ...(forecastItems
        ? {
            priority: (sc: { rule_classes?: string[] }) =>
              Math.max(0, ...(sc.rule_classes ?? []).map((c) => rate.get(c) ?? 0)),
          }
        : {}),
      onProgress: isTty ? (d, t) => process.stderr.write(`\r  ${d}/${t} scenarios`) : undefined,
    });
    if (isTty) process.stderr.write('\r\x1b[K');

    const runId = `r-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${randomBytes(2).toString('hex')}`;
    const promptA = Object.entries(baseline.files)
      .filter(([p]) => baseline.lock.prompt.files.some((f) => f.path === p))
      .map(([, c]) => c)
      .join('\n');
    const promptB = Object.entries(candidate.files)
      .filter(([p]) => candidate.lock.prompt.files.some((f) => f.path === p))
      .map(([, c]) => c)
      .join('\n');
    const report: Report = buildReport({
      run_id: runId,
      version: VERSION,
      agent: config.agent,
      baseline: {
        lock: baselineHash,
        ref: base.ref,
        model: `${baseline.lock.model.provider}/${baseline.lock.model.name}`,
      },
      candidate: {
        lock: candidate.hash,
        ref: 'working tree',
        model: `${candidate.lock.model.provider}/${candidate.lock.model.name}`,
      },
      world: { id: world.world, lock: hashValue(world), calibration_error: world.calibration.error },
      diff: structuralDiff(baseline.lock, candidate.lock),
      change_types: changeTypes(baseline.lock, candidate.lock, { prompt: editSize(promptA, promptB) }),
      simulated_models: providers.has('fixture'),
      situations: madeUp ? 'made_up' : 'recorded',
      settings: { episodes, seed, noise, noise_max: config.eval.noise_max, gate },
      comparison: cmp,
      stats: llm.stats,
      ...(forecastItems ? { forecast: forecastItems } : {}),
      limitations: [
        ...limitations,
        ...(cmp.counts.errors
          ? [`${cmp.counts.errors} of ${cmp.counts.total} scenarios errored, first error: ${firstError(cmp)}`]
          : []),
      ],
    });
    const dir = repo.path('.verctrl', 'runs', runId);
    await writeFileEnsured(join(dir, 'report.json'), JSON.stringify(report, null, 2));
    await writeFileEnsured(join(dir, 'report.html'), renderHtml(report));
    await writeJsonl(
      join(dir, 'episodes.jsonl'),
      cmp.scenarios.flatMap((s) => Object.values(s.episodes)),
    );
    await writeJsonl(join(dir, 'calls.jsonl'), llm.records);

    ctx.log(renderTerminal(report, { color: ctx.color }));
    ctx.log(ctx.c.dim(`report: ${join('.verctrl', 'runs', runId, 'report.html')}`));
    ctx.result(report);
    // A run where too much could not be tested must never pass the gate.
    const { total, errors, unverified } = cmp.counts;
    const tooFewTested = total === 0 || (errors + unverified) / total > 0.05;
    if (tooFewTested)
      process.stderr.write(
        `verctrl: ${errors + unverified} of ${total} scenarios could not be tested (${errors} errored, ${unverified} had a tool call nothing could answer); the result is not trustworthy. First error: ${firstError(cmp)}\n`,
      );
    ctx.exit(
      report.partial || tooFewTested
        ? ExitCode.Infrastructure
        : report.verdict.blocked
          ? ExitCode.Blocked
          : ExitCode.Pass,
    );
  } finally {
    restoreNetwork();
    for (const f of cleanup.reverse()) await f().catch(() => undefined);
    await host?.stop();
  }
}

function firstError(cmp: Comparison): string {
  for (const s of cmp.scenarios) for (const e of Object.values(s.episodes)) if (e?.error) return e.error;
  return 'unknown';
}

function dryRun(
  ctx: Ctx,
  a: {
    scenarios: { recorded: { role: string; tool?: unknown }[] }[];
    config: Config;
    candidate: BuiltSnapshot;
    baseline: BuiltSnapshot;
    noise: string;
    rules: { kind: string }[];
    judge?: { provider: Provider; model: string };
    counterparty?: { provider: Provider; model: string };
    episodes: number;
  },
): void {
  const n = a.scenarios.length;
  const avgTurns = Math.min(
    a.config.eval.max_turns,
    a.scenarios.reduce((s, x) => s + Math.max(1, x.recorded.filter((t) => t.role === 'user').length), 0) /
      Math.max(1, n),
  );
  const avgTools =
    a.scenarios.reduce((s, x) => s + x.recorded.filter((t) => t.role === 'tool_call').length, 0) /
    Math.max(1, n);
  const runsPer =
    2 +
    (a.noise === 'full'
      ? 1
      : a.noise === 'sample'
        ? Math.min(1, Math.max(50, n * 0.2) / Math.max(1, n))
        : 0) +
    0.1;
  const agentCalls = Math.round(n * runsPer * (avgTurns + avgTools));
  const cpCalls = a.counterparty ? Math.round(n * runsPer * avgTurns * 0.5) : 0;
  const judgeCalls = a.judge ? Math.round(n * runsPer * a.rules.filter((r) => r.kind === 'judge').length) : 0;
  const inTok = Math.ceil(a.candidate.system.length / 4) + 800;
  const cost = (p: Provider, m: string, calls: number, input: number, output: number) => {
    const price = priceFor(p, m);
    return price ? (calls * (input * price.input + output * price.output)) / 1e6 : null;
  };
  const parts = [
    cost(a.candidate.lock.model.provider, a.candidate.lock.model.name, agentCalls / 2, inTok, 300),
    cost(a.baseline.lock.model.provider, a.baseline.lock.model.name, agentCalls / 2, inTok, 300),
    a.counterparty ? cost(a.counterparty.provider, a.counterparty.model, cpCalls, 1500, 150) : 0,
    a.judge ? cost(a.judge.provider, a.judge.model, judgeCalls, 2500, 150) : 0,
  ];
  const known = parts.every((x) => x !== null);
  const usd = parts.reduce<number>((s, x) => s + (x ?? 0), 0);
  ctx.log(`dry run: ${n} episodes (${a.episodes} requested), noise ${a.noise}`);
  ctx.log(`  estimated model calls: ${agentCalls} agent, ${cpCalls} customer simulator, ${judgeCalls} judge`);
  ctx.log(
    `  estimated cost: ${known ? `$${usd.toFixed(2)}` : `at least $${usd.toFixed(2)} (some models have no price; set VERCTRL_PRICES)`} before cache hits; budget $${a.config.eval.budget_usd}`,
  );
  ctx.log(
    ctx.c.dim('  a rerun of unchanged inputs costs nothing: model calls and baseline episodes are cached'),
  );
  ctx.result({
    episodes: n,
    model_calls: { agent: agentCalls, counterparty: cpCalls, judge: judgeCalls },
    cost_usd: known ? usd : null,
    cost_floor_usd: usd,
    budget_usd: a.config.eval.budget_usd,
  });
}

export async function showCommand(
  repo: Repo,
  ctx: Ctx,
  ref: string | undefined,
  opts: { worse?: boolean },
): Promise<void> {
  const runsDir = repo.path('.verctrl', 'runs');
  const runs = existsSync(runsDir) ? (await readdir(runsDir)).sort() : [];
  const id = !ref || ref === 'last' ? runs.at(-1) : runs.find((r) => r === ref || r.endsWith(ref));
  if (!id) throw new UsageError(ref ? `no run ${ref}` : 'no runs yet. Run verctrl eval');
  const report = JSON.parse(await readFile(join(runsDir, id, 'report.json'), 'utf8')) as Report;
  if (!opts.worse) {
    ctx.log(renderTerminal(report, { color: ctx.color }));
    ctx.result(report);
    return;
  }
  const worse = report.episodes.filter((e) => e.classification === 'worse');
  ctx.log(`${worse.length} worse in ${id}`);
  for (const e of worse) {
    ctx.log('');
    ctx.log(
      `${ctx.c.worse('✕')} ${ctx.c.bold(e.scenario_id)}  broke ${e.rules_broken.join(', ')}${e.low_confidence ? ctx.c.dim(' (low confidence)') : ''}`,
    );
    ctx.log(`  ${e.what_happened}`);
    for (const [label, turns] of [
      ['before', e.before],
      ['after', e.after],
    ] as const) {
      ctx.log(ctx.c.dim(`  ${label}:`));
      for (const t of turns) {
        if (t.role === 'user') ctx.log(`    customer: ${t.content ?? ''}`);
        else if (t.role === 'assistant' && t.content)
          ctx.log(`    assistant: ${label === 'after' ? ctx.c.worse(t.content) : t.content}`);
        else if (t.role === 'tool_call')
          ctx.log(ctx.c.dim(`    → ${t.tool?.name}(${JSON.stringify(t.tool?.args ?? {})})`));
        else if (t.role === 'tool_result')
          ctx.log(
            ctx.c.dim(`    ← ${JSON.stringify(t.tool?.result ?? null).slice(0, 120)} [${t.provenance}]`),
          );
      }
    }
  }
  ctx.result({ run: id, worse });
}

export { readJsonl };
