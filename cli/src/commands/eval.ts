import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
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
  assumedPrice,
  fsCache,
  hasCredentials,
  hostAllowed,
  hostHelp,
  keyHelp,
  LlmClient,
  PROVIDER_HOSTS,
  placeOf,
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
import { type Ctx, makeCtx } from '../context.js';
import { readDotenv } from '../dotenv.js';
import { copyInstalled, redirectedEnv } from '../installed.js';
import { parseModelArg } from '../models.js';
import { CLI } from '../name.js';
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
  withCode,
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
  /** Rehearse this model in place of the app's own: `provider/name`, or a name whose family says the provider. */
  model?: string;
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
    `no baseline: commit a snapshot first (${CLI} commit -m "baseline"), or pass --baseline <ref|hash>`,
  );
}

const onThisMachine = (url?: string) =>
  !!url && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(url);
const keyFor = (p: Provider, url?: string) => hasCredentials(p, process.env, undefined, url);
const isPinned = (s: BuiltSnapshot) => !s.lock.model.name.startsWith('$');
const modelId = (s: BuiltSnapshot) => `${s.lock.model.provider}/${s.lock.model.name}`;

export async function evalCommand(repo: Repo, ctx: Ctx, opts: EvalOptions): Promise<void> {
  const config = await withCode(repo, await loadConfig(repo));
  const rules = await loadRules(repo);
  if (!rules.rules.length)
    throw new UsageError(
      `no rules to check against. Add one: ${CLI} rules add "Never promise a delivery date"`,
    );
  const world = await readWorldLock(repo);
  const allScenarios = await loadScenarios(repo);
  if (world && !allScenarios.length)
    throw new UsageError(
      `world.lock lists ${world.scenarios.count} situations, but they are not in this copy of the project: they stay on the machine that built them. ` +
        `To share them with CI and your team (personal details are masked), run there: ${CLI} ci github (or gitlab), then commit and push`,
    );
  if (!world) throw new UsageError(`no world yet: ${CLI} traces import <file|dir> && ${CLI} world build`);

  const committed = await currentLock(repo);
  const now = opts.model
    ? await buildSnapshot(workingTree(repo), config, rules, committed, opts.ci ? { prefer: 'lock' } : {})
    : undefined;
  const wanted =
    opts.model && now ? parseModelArg(opts.model, now.lock.model.provider, now.baseUrl) : undefined;
  if (wanted === null)
    throw new UsageError(
      `which service runs ${opts.model}? Put its name in front, for example groq/${opts.model}, openrouter/${opts.model} or ollama/${opts.model}`,
    );
  // In CI, agent.lock says which model this change uses: the runner's own environment does not.
  const candidate = await buildSnapshot(workingTree(repo), config, rules, committed, {
    ...(wanted ? { model: wanted } : {}),
    ...(opts.ci ? { prefer: 'lock' as const } : {}),
  });
  // Trying another model: the app as it is now, on its own model, is what it is compared with.
  const base: { ref: string; source: SnapshotSource; lock: AgentLock | null } = opts.baseline
    ? { ref: opts.baseline, ...(await resolveSource(repo, opts.baseline)) }
    : wanted
      ? { ref: 'working tree', source: workingTree(repo), lock: null }
      : await defaultBaseline(repo, !!opts.ci);
  const own = !!wanted && !opts.baseline;
  const baseConfig = own ? config : await configAt(base.source, config);
  const baseline = base.lock
    ? await buildSnapshot(base.source, baseConfig, rules, base.lock, { prefer: 'lock' })
    : await buildSnapshot(base.source, baseConfig, rules, committed, opts.ci ? { prefer: 'lock' } : {});
  const baselineHash = base.lock ? hashValue(base.lock) : baseline.hash;
  const http = config.runtime.kind === 'http';
  if (wanted && http && !candidate.modelEnv)
    throw new UsageError(
      'verCtrl cannot switch the model inside your server: it is written in the code. Read it from an environment variable with your current model as the default ' +
        `(process.env.AGENT_MODEL ?? '…', or os.getenv("AGENT_MODEL", "…")), run ${CLI} init --force, and try again`,
    );
  if (wanted && modelId(baseline) === modelId(candidate))
    throw new UsageError(
      `your app already uses ${modelId(candidate)}: name another model to compare it with`,
    );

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
  // Trying models: the judge and the customers stay the same for each one.
  const app = wanted ? baseline : candidate;
  const agentProvider = app.lock.model.provider;
  const role = (ref: Config['eval']['judge'], r: 'judge' | 'counterparty' | 'generated_twin') => {
    try {
      return resolveModel(ref, r, agentProvider, process.env, {
        model: app.lock.model.name,
        ...(app.baseUrl ? { base_url: app.baseUrl } : {}),
      });
    } catch {
      return undefined;
    }
  };
  const limitations: string[] = [];
  if (base.lock && !isPinned(baseline) !== !isPinned(candidate))
    limitations.push(
      `the ${isPinned(baseline) ? 'new' : 'old'} version does not say which model it uses: set its environment variable and run ${CLI} commit`,
    );
  if (base.lock && isPinned(candidate) && base.lock.model.name.startsWith('$'))
    limitations.push(
      `the old version did not record its model, so a switch of model since then is not tested`,
    );
  // A pass must say what the snapshot could not make out.
  limitations.push(
    ...new Set([
      ...candidate.warnings.filter((w) => !http || !w.startsWith('model name is not set')),
      ...(own ? [] : baseline.warnings.filter((w) => /agent\.lock/.test(w))),
    ]),
  );
  limitations.push(...notRehearsed(baseline, candidate, http));
  const usable = <T extends { provider: Provider; model: string; base_url?: string }>(
    m: T | undefined,
    what: string,
    without: string,
  ): T | undefined => {
    if (!m) {
      limitations.push(`no model for the ${what}: ${without}`);
      return undefined;
    }
    if (!keyFor(m.provider, m.base_url)) {
      limitations.push(
        `no credentials for ${placeOf(m.provider, m.base_url)} (${what}, ${m.model}; ${keyHelp(m.provider, m.base_url)}): ${without}`,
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
  const builtin = [...(http ? [] : [candidate]), ...(baseConfig.runtime.kind === 'http' ? [] : [baseline])];
  for (const snap of builtin)
    if (!opts.dryRun && !keyFor(snap.lock.model.provider, snap.baseUrl))
      throw new UsageError(
        `no credentials for ${placeOf(snap.lock.model.provider, snap.baseUrl)}, which runs ${snap === candidate ? 'the agent itself' : 'the old version of your agent'}: ${keyHelp(snap.lock.model.provider, snap.baseUrl)}.`,
      );
  for (const r of [judge, counterparty, generated]) if (r) providers.add(r.provider);

  for (const l of limitations) ctx.log(ctx.c.worse(`warning: ${l}`));
  for (const snap of builtin)
    if (!isPinned(snap))
      throw new UsageError(
        `no model for the ${snap === baseline ? 'old' : 'new'} version: ${snap.modelEnv ? `set ${snap.modelEnv} (in your shell or .env)` : snap.warnings.filter((w) => /model/.test(w)).join('. ') || 'set components.model in .verctrl/config.yaml'}`,
      );
  // An address in a project's files gets the chats and a key: only services everybody knows, or ones you allowed.
  for (const url of [...builtin.map((s) => s.baseUrl), judge?.base_url, counterparty?.base_url])
    if (url && !opts.dryRun && !hostAllowed(url)) throw new UsageError(hostHelp(url));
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
    assumePrices: true,
    guardHosts: true,
  });
  // The budget counts dollars, so it cannot stop a model whose price is unknown.
  const paid: { provider: Provider; model: string; base_url?: string }[] = [
    judge,
    counterparty,
    generated,
  ].filter((m) => !!m);
  for (const s of builtin)
    paid.push({
      provider: s.lock.model.provider,
      model: s.lock.model.name,
      ...(s.baseUrl ? { base_url: s.baseUrl } : {}),
    });
  const unpriced: string[] = [];
  for (const m of new Map(paid.map((x) => [`${x.provider}/${x.model}`, x])).values()) {
    if (m.provider === 'fixture' || priceFor(m.provider, m.model)) continue;
    const id = `${m.provider}/${m.model}`;
    const guess = assumedPrice(m.provider, m.model, m.base_url);
    if (!guess) unpriced.push(id);
    else if (guess.output)
      ctx.log(
        ctx.c.dim(
          `no price is known for ${id} yet: counted at $${guess.input} in and $${guess.output} out per million tokens, a cautious guess. Set VERCTRL_PRICES for the real one.`,
        ),
      );
  }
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
  for (const m of [baseline.baseUrl, candidate.baseUrl, judge?.base_url, counterparty?.base_url])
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
      const env =
        snap.modelEnv && isPinned(snap) ? { [snap.modelEnv]: snap.modelValue ?? snap.lock.model.name } : {};
      if (cfg.runtime.kind === 'http') {
        let cwd = repo.root;
        let dotenv: Record<string, string> = {};
        let moved: Record<string, string> = {};
        // The server's own code is not in agent.lock: the baseline is cached by its git tree, the candidate never.
        let version: string | null = null;
        if (which === 'baseline' && (opts.baseline || !wanted)) {
          const { commit } = base.source;
          if (!commit)
            throw new UsageError(
              'the http runtime starts the old version of your server from git: pass a git ref as --baseline, not a snapshot',
            );
          const top = await mkdtemp(join(tmpdir(), 'verctrl-baseline-'));
          await rm(top, { recursive: true, force: true });
          await git(repo.root, ['worktree', 'add', '--detach', top, commit]);
          const folder = await git(repo.root, ['rev-parse', '--show-prefix']);
          cleanup.push(async () => {
            await git(repo.root, ['worktree', 'remove', '--force', top]).catch(() => undefined);
            await rm(top, { recursive: true, force: true }).catch(() => undefined);
            await git(repo.root, ['worktree', 'prune']).catch(() => undefined);
          });
          // Paths that programs print and compare have no links in them.
          const at = await realpath(top);
          const packages = await copyInstalled(repo, at, commit);
          moved = await redirectedEnv(repo, at);
          if (packages && baseline.lock.deps.lockfile !== candidate.lock.deps.lockfile)
            limitations.push(
              'your dependencies changed: unless its start command installs them, the old version ran with the packages installed now, so the effect of that change is not tested',
            );
          cwd = join(at, folder);
          // A clean checkout has no .env. What the shell sets still wins.
          dotenv = Object.fromEntries(
            Object.entries(readDotenv(repo)).filter(([k]) => process.env[k] === undefined),
          );
          const tree = await git(repo.root, ['rev-parse', `${commit}^{tree}`]);
          version = hashValue({ tree, folder, runtime: cfg.runtime, env, dotenv, packages });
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
          env: { ...dotenv, ...moved, ...env },
        });
        await agent.start().catch((e: Error) => {
          if (which === 'candidate' || cwd === repo.root) throw e;
          throw new Error(
            `the old version of your server did not start. It runs from a clean checkout with a copy of your installed packages and .env: whatever else git ignores, such as a build folder, must be made by runtime.start (for example npm run build && npm start).\n${e.message}`,
          );
        });
        cleanup.push(() => agent.stop());
        return { id, agent, version };
      }
      return {
        id,
        // Everything that shapes its answers: a lock can be older than the files it stands for.
        version: hashValue({
          model: snap.lock.model.name,
          provider: snap.lock.model.provider,
          params: snap.lock.model.params,
          base_url: snap.baseUrl ?? null,
          system: snap.system,
          tools: snap.tools,
        }),
        agent: new BuiltinAgent(
          {
            provider: snap.lock.model.provider,
            model: snap.lock.model.name,
            ...(snap.baseUrl ? { base_url: snap.baseUrl } : {}),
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
      // A model on this machine answers one chat after the other, and slower.
      timeout_ms: config.eval.timeout_s * 1000 * (paid.some((m) => onThisMachine(m.base_url)) ? 5 : 1),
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
        ref: wanted ? `working tree on ${modelId(candidate)}` : 'working tree',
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

    ctx.log(renderTerminal(report, { cli: CLI, color: ctx.color }));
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

/** Changes to the app that this run did not exercise. A pass must never read as if they were tested. */
function notRehearsed(a: BuiltSnapshot, b: BuiltSnapshot, http: boolean): string[] {
  if (http) return [];
  const before = new Map((a.lock.code ?? []).map((f) => [f.path, f]));
  const added = a.lock.code
    ? (b.lock.code ?? []).filter((f) => !before.has(f.path) && f.models.some((m) => m !== b.lock.model.name))
    : [];
  const changed = (b.lock.code ?? []).filter(
    (f) => before.has(f.path) && before.get(f.path)?.hash !== f.hash,
  );
  const out = added.map(
    (f) =>
      `${f.path} is new and uses ${f.models.join(', ')}: only the main model is rehearsed here. The http runtime runs your own code with all of them`,
  );
  for (const f of changed) {
    const old = before.get(f.path)?.models ?? [];
    const swap = (x: string[], y: string[], main: string) => x.filter((m) => !y.includes(m) && m !== main);
    const gone = swap(old, f.models, a.lock.model.name);
    const fresh = swap(f.models, old, b.lock.model.name);
    if (gone.length || fresh.length)
      out.push(
        `${f.path} also changed another model (${gone.join(', ') || 'none'} → ${fresh.join(', ') || 'none'}): only the main model is rehearsed here. The http runtime runs your own code with all of them`,
      );
  }
  if (changed.length && !out.length && !changeTypes(a.lock, b.lock).length)
    out.push(
      `only code changed (${changed.map((f) => f.path).join(', ')}), and this run rehearses the prompt, tools and model. The http runtime runs your own code`,
    );
  return out;
}

export interface ModelRow {
  model: string;
  same?: number;
  better?: number;
  worse?: number;
  noisy?: number;
  tested?: number;
  blocked?: boolean;
  /** USD per million tokens, when known. */
  price?: { input: number; output: number } | null;
  cost_usd?: number;
  run?: string;
  error?: string;
}

/** Rehearses the app as it is on each of these models, and says how each did against the one it uses now. */
export async function compareCommand(
  repo: Repo,
  ctx: Ctx,
  models: string[],
  opts: Omit<EvalOptions, 'model' | 'baseline'>,
): Promise<void> {
  const rows: ModelRow[] = [];
  let now = '';
  for (const model of [...new Set(models)]) {
    if (opts.dryRun) {
      ctx.log(ctx.c.bold(model));
      await evalCommand(repo, ctx, { ...opts, model });
      rows.push({ model, ...(ctx.output as object) });
      continue;
    }
    ctx.log(ctx.c.dim(`rehearsing on ${model}…`));
    const quiet = makeCtx({ json: true });
    try {
      await evalCommand(repo, quiet, { ...opts, model, gate: 'no-regressions' });
      const r = quiet.output as Report;
      now = r.baseline.model;
      const id = r.candidate.model;
      const [provider, ...name] = id.split('/');
      rows.push({
        model: id,
        same: r.counts.same,
        better: r.counts.better,
        worse: r.counts.worse,
        noisy: r.counts.noisy,
        tested: r.counts.total - r.counts.errors - r.counts.unverified,
        blocked: r.verdict.blocked,
        price: priceFor(provider as Provider, name.join('/')),
        cost_usd: r.cost.usd,
        run: r.run_id,
        ...(quiet.exitCode === ExitCode.Infrastructure
          ? { error: r.partial_reason ?? 'too few situations could be tested' }
          : {}),
      });
    } catch (e) {
      rows.push({ model, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (opts.dryRun) {
    ctx.result({ models: rows });
    return;
  }
  if (now) {
    ctx.log('');
    ctx.log(`Your app as it is now, on each model, compared with ${ctx.c.bold(now)}:`);
    ctx.log('');
    const w = Math.max(5, ...rows.map((r) => r.model.length)) + 2;
    const cell = (v: unknown, n = 8) => String(v ?? '').padStart(n);
    ctx.log(
      ctx.c.dim(
        `${'model'.padEnd(w)}${cell('same')}${cell('better')}${cell('worse')}${cell('noisy')}${cell('price in/out', 15)}  result`,
      ),
    );
    for (const r of rows) {
      if (r.same === undefined) continue;
      const price = r.price ? `$${r.price.input}/$${r.price.output}` : 'unknown';
      const result = r.error
        ? ctx.c.worse('not enough tested')
        : r.blocked
          ? ctx.c.worse('would be blocked')
          : ctx.c.better('nothing broke');
      ctx.log(
        `${r.model.padEnd(w)}${cell(r.same)}${ctx.c.better(cell(r.better))}${ctx.c.worse(cell(r.worse))}${cell(r.noisy)}${cell(price, 15)}  ${result}`,
      );
    }
    ctx.log('');
    ctx.log(ctx.c.dim(`price: US dollars per million tokens. See what broke: ${CLI} show <run> --worse`));
    for (const r of rows) if (r.run) ctx.log(ctx.c.dim(`  ${r.model}: ${r.run}`));
  }
  for (const r of rows) if (r.error) ctx.log(ctx.c.worse(`${r.model}: ${r.error}`));
  ctx.result({ baseline: now || null, models: rows });
  if (rows.every((r) => r.error)) ctx.exit(ExitCode.Infrastructure);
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
    judge?: { provider: Provider; model: string; base_url?: string };
    counterparty?: { provider: Provider; model: string; base_url?: string };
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
  const cost = (p: Provider, m: string, calls: number, input: number, output: number, url?: string) => {
    const price = priceFor(p, m) ?? assumedPrice(p, m, url);
    return price ? (calls * (input * price.input + output * price.output)) / 1e6 : null;
  };
  const parts = [
    cost(
      a.candidate.lock.model.provider,
      a.candidate.lock.model.name,
      agentCalls / 2,
      inTok,
      300,
      a.candidate.baseUrl,
    ),
    cost(
      a.baseline.lock.model.provider,
      a.baseline.lock.model.name,
      agentCalls / 2,
      inTok,
      300,
      a.baseline.baseUrl,
    ),
    a.counterparty
      ? cost(a.counterparty.provider, a.counterparty.model, cpCalls, 1500, 150, a.counterparty.base_url)
      : 0,
    a.judge ? cost(a.judge.provider, a.judge.model, judgeCalls, 2500, 150, a.judge.base_url) : 0,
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
  if (!id) throw new UsageError(ref ? `no run ${ref}` : `no runs yet. Run ${CLI} eval`);
  const report = JSON.parse(await readFile(join(runsDir, id, 'report.json'), 'utf8')) as Report;
  if (!opts.worse) {
    ctx.log(renderTerminal(report, { cli: CLI, color: ctx.color }));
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
    ctx.log(ctx.c.dim(`  keep it as a permanent test: ${CLI} incident add ${e.scenario_id}`));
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
