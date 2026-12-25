import { ExitCode } from '@verctrl/core';
import { BudgetExceededError, fsCache, LlmClient, resolveModel } from '@verctrl/llm';
import { STARTER_RULES } from '@verctrl/rules';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { evalCommand, showCommand } from './commands/eval.js';
import { initCommand } from './commands/init.js';
import { rulesAdd, rulesList, rulesTest } from './commands/rules.js';
import {
  branchCommand,
  checkoutCommand,
  commitSnapshot,
  diffCommand,
  explainCommand,
  rollbackCommand,
  statusCommand,
} from './commands/snapshot.js';
import { incidentAdd, tracesImport, worldBuild, worldStatus } from './commands/world.js';
import { type Ctx, makeCtx } from './context.js';
import { findRepo, loadConfig, UsageError } from './repo.js';
import { VERSION } from './version.js';

export { VERSION };

/** A whole number of at least `min`. A typo is refused: it must never turn into a run that tests nothing. */
const count =
  (min = 1) =>
  (v: string): number => {
    const n = Number(v);
    if (!v.trim() || !Number.isInteger(n) || n < min)
      throw new InvalidArgumentError(`expected a whole number of ${min} or more.`);
    return n;
  };
const usd = (v: string): number => {
  const n = Number(v);
  if (!v.trim() || !Number.isFinite(n) || n <= 0)
    throw new InvalidArgumentError('expected an amount above 0, for example 2.50.');
  return n;
};

export function buildProgram(onCtx: (ctx: Ctx) => void): Command {
  const program = new Command('verctrl')
    .description('Change your AI app without breaking it: rehearse every change before you publish.')
    .version(VERSION, '-v, --version', 'print the verctrl version')
    .option('--json', 'machine-readable output on stdout')
    .option('--no-color', 'no colour in output')
    .option('-C, --cwd <dir>', 'run as if started in <dir>')
    .exitOverride()
    .showHelpAfterError();

  const wrap =
    (fn: (ctx: Ctx, ...a: unknown[]) => Promise<void>) =>
    async (...a: unknown[]) => {
      const g = program.opts<{ json?: boolean; color?: boolean }>();
      const ctx = makeCtx({ json: !!g.json, ...(g.color === false ? { color: false } : {}) });
      onCtx(ctx);
      await fn(ctx, ...a);
    };
  const repo = () => findRepo(program.opts<{ cwd?: string }>().cwd ?? process.cwd());
  const judgeFor = async () => {
    const r = await repo();
    const cfg = await loadConfig(r);
    try {
      const m = resolveModel(cfg.eval.judge, 'judge', cfg.components.model.provider);
      if (m.provider === 'fixture') {
        const { loadFixtureModels } = await import('./commands/eval.js');
        await loadFixtureModels(r);
      }
      return {
        client: new LlmClient({ cache: fsCache(r.path('.verctrl', 'cache', 'llm')) }),
        model: { provider: m.provider, model: m.model, ...(m.base_url ? { base_url: m.base_url } : {}) },
      };
    } catch {
      return undefined;
    }
  };

  program
    .command('version')
    .description('print the verctrl version')
    .action(
      wrap(async (ctx) => {
        ctx.log(`verctrl ${VERSION}`);
        ctx.result({ version: VERSION });
      }),
    );

  program
    .command('init')
    .description('detect the agent, write .verctrl/config.yaml, create agent.lock')
    .option('--force', 're-detect even if a config exists')
    .option('--name <agent>', 'agent name')
    .action(wrap(async (ctx, o) => initCommand(await repo(), ctx, o as { force?: boolean; name?: string })));

  program
    .command('commit')
    .description(
      're-read the repo, write a new agent.lock, store blobs (with -m inside git, also git commit)',
    )
    .option('-m, --message <msg>', 'snapshot message; inside git this also makes a git commit')
    .action(
      wrap(async (ctx, o) => {
        const { message } = o as { message?: string };
        await commitSnapshot(await repo(), ctx, { ...(message ? { message } : {}), gitCommit: !!message });
      }),
    );

  program
    .command('status')
    .description('what changed since the last snapshot, in plain words')
    .action(wrap(async (ctx) => statusCommand(await repo(), ctx)));
  program
    .command('branch <name>')
    .description('create a git branch')
    .action(wrap(async (ctx, name) => branchCommand(await repo(), ctx, name as string)));
  program
    .command('diff <a> [b]')
    .description(
      'structural diff of two snapshots (git refs or hashes, a...b or a b), and worlds if both have one',
    )
    .action(wrap(async (ctx, a, b) => diffCommand(await repo(), ctx, a as string, b as string | undefined)));
  program
    .command('explain <ref>')
    .description('plain-English description of a snapshot, or of the world (w-N)')
    .action(wrap(async (ctx, ref) => explainCommand(await repo(), ctx, ref as string)));
  program
    .command('checkout <ref>')
    .description("restore a snapshot's files")
    .option('--force', 'overwrite changes that are in no snapshot or commit')
    .action(
      wrap(async (ctx, ref, o) =>
        checkoutCommand(await repo(), ctx, ref as string, o as { force?: boolean }),
      ),
    );
  program
    .command('rollback')
    .description('check out the previous snapshot')
    .option('--force', 'overwrite changes that are in no snapshot or commit')
    .action(wrap(async (ctx, o) => rollbackCommand(await repo(), ctx, o as { force?: boolean })));

  const traces = program.command('traces').description('import production traces');
  traces
    .command('import <path>')
    .description('import and redact traces from a file or directory')
    .addOption(
      new Option('--format <format>', 'trace format').choices(['otel', 'langfuse', 'langsmith', 'chat']),
    )
    .action(
      wrap(async (ctx, path, o) => tracesImport(await repo(), ctx, path as string, o as { format?: 'otel' })),
    );

  const world = program.command('world').description('the simulated world the agent is rehearsed in');
  world
    .command('build')
    .description('build scenarios from imported traces (or made-up customers) and write world.lock')
    .option('--made-up <n>', 'no traces yet: write n made-up customers from --about and your rules', count())
    .option('--about <text>', 'what your agent does, in a sentence or two (default: the start of its prompt)')
    .option('--budget <usd>', 'model spend cap for writing made-up customers (default 2)', usd)
    .action(
      wrap(async (ctx, o) =>
        worldBuild(await repo(), ctx, o as { madeUp?: number; about?: string; budget?: number }),
      ),
    );
  world
    .command('status')
    .description('scenario counts, twin kinds, calibration')
    .action(wrap(async (ctx) => worldStatus(await repo(), ctx)));

  const rules = program.command('rules').description('plain-English rules every episode is checked against');
  rules
    .command('list')
    .description('list rules')
    .action(wrap(async (ctx) => rulesList(await repo(), ctx)));
  rules
    .command('add [text...]')
    .description('add rules in plain English (compiled to a deterministic check when possible, else a judge)')
    .option('--id <id>', 'rule id')
    .addOption(new Option('--severity <s>', 'required blocks; warn reports').choices(['required', 'warn']))
    .option('--class <class>', 'rule class (see docs)')
    .option('--confirm', 'confirm the generated judge examples')
    .addOption(
      new Option('--library <domain>', 'add starter rules').choices([
        ...new Set(STARTER_RULES.map((r) => r.domain)),
        'all',
      ]),
    )
    .action(
      wrap(async (ctx, text, o) => {
        const words = (text as string[]) ?? [];
        // "Rule one" "Rule two": each quoted sentence is a rule. Words without quotes make one together.
        const rules = words.every((w) => /\S\s+\S/.test(w)) ? words : [words.join(' ')];
        const j = await judgeFor();
        await rulesAdd(await repo(), ctx, rules, o as never, j);
      }),
    );
  rules
    .command('pull')
    .description('cloud: write the rules an admin approved to .verctrl/rules.yaml')
    .option('--project <name>', 'project (default: the agent name)')
    .action(
      wrap(async (ctx, o) => {
        const { rulesPullCommand } = await import('./commands/cloud.js');
        await rulesPullCommand(await repo(), ctx, o as { project?: string });
      }),
    );
  program
    .command('suite')
    .description("the team's shared suite (cloud)")
    .command('pull')
    .description("pull the team's shared incidents into the local world")
    .option('--project <name>', 'project (default: the agent name)')
    .action(
      wrap(async (ctx, o) => {
        const { suitePullCommand } = await import('./commands/cloud.js');
        await suitePullCommand(await repo(), ctx, o as { project?: string });
      }),
    );
  rules
    .command('test <id>')
    .description('run one rule over recorded conversations to see how it scores before relying on it')
    .option('-n <count>', 'conversations', count(), 50)
    .action(
      wrap(async (ctx, id, o) =>
        rulesTest(await repo(), ctx, id as string, { n: (o as { n: number }).n }, await judgeFor()),
      ),
    );

  program
    .command('eval')
    .description('rehearse the working tree against a baseline in the pinned world')
    .option('--baseline <ref>', 'git ref or snapshot hash (default: merge base with the default branch)')
    .option('--episodes <n>', 'scenarios to sample', count())
    .option('--seed <s>', 'sampling and run seed', count(0))
    .addOption(new Option('--noise <mode>', 'noise baseline').choices(['full', 'sample', 'off']))
    .addOption(
      new Option('--gate <gate>', 'what blocks').choices([
        'no-regressions',
        'no-required-failures',
        'report-only',
      ]),
    )
    .option('--budget <usd>', 'model spend cap for this run', usd)
    .option('--concurrency <n>', 'parallel scenarios', count())
    .option('--dry-run', 'print episodes, estimated model calls and cost, then exit')
    .option('--ci', 'non-interactive: no progress, no colour')
    .option('--push', 'upload the run to verCtrl cloud (needs verctrl login or VERCTRL_TOKEN)')
    .option('--forecast', 'fetch the break forecast first (needs login): risky scenarios run first')
    .action(
      wrap(async (ctx, o) => {
        const opts = o as Parameters<typeof evalCommand>[2] & { push?: boolean };
        const r = await repo();
        await evalCommand(r, ctx, opts);
        if (opts.push) {
          const { pushCommand } = await import('./commands/cloud.js');
          const code = ctx.exitCode;
          await pushCommand(r, ctx, undefined, { ci: !!opts.ci });
          ctx.exit(code);
        }
      }),
    );

  program
    .command('show [run]')
    .description("show a run's report (default: the last run)")
    .option('--worse', 'worse episodes with before and after')
    .action(
      wrap(async (ctx, run, o) =>
        showCommand(await repo(), ctx, run as string | undefined, o as { worse?: boolean }),
      ),
    );

  const incident = program.command('incident').description('turn episodes into permanent scenarios');
  incident
    .command('add <episode-id>')
    .description('turn an episode into a permanent scenario')
    .option('--share', "also add it to the team's shared suite (cloud, Team)")
    .option('--project <name>', 'project (default: the agent name)')
    .action(
      wrap(async (ctx, id, o) => {
        const r = await repo();
        await incidentAdd(r, ctx, id as string);
        const opts = o as { share?: boolean; project?: string };
        if (opts.share) {
          const { shareIncident } = await import('./commands/cloud.js');
          await shareIncident(
            r,
            ctx,
            `incident:${(ctx.output as { incident: string }).incident.replace(/^incident:/, '')}`,
            opts,
          );
        }
      }),
    );

  // Cloud commands (SPEC section 15 and 18). Loaded lazily so local use never touches them.
  for (const [name, desc] of [
    ['login', 'log in to verCtrl cloud (device flow)'],
    ['logout', 'forget the stored token'],
    ['whoami', 'show the logged-in user and org'],
  ] as const) {
    program
      .command(name)
      .description(desc)
      .action(
        wrap(async (ctx) => {
          const m = await import('./commands/cloud.js');
          await m[`${name}Command`](ctx);
        }),
      );
  }
  program
    .command('push [run]')
    .description('upload a run to the cloud for a hosted report (default: the last run)')
    .option('--ci', 'use VERCTRL_TOKEN; exit 1 when the run blocked')
    .option('--world', 'also upload world.lock, rules and the masked scenarios (needed for hosted runs)')
    .option('--share', 'also create a share link')
    .option('--project <name>', 'project name or slug (default: the agent name)')
    .action(
      wrap(async (ctx, run, o) => {
        const { pushCommand } = await import('./commands/cloud.js');
        await pushCommand(
          await repo(),
          ctx,
          run as string | undefined,
          o as { ci?: boolean; world?: boolean; share?: boolean; project?: string },
        );
      }),
    );
  program
    .command('forecast [diff]')
    .description('cloud: break forecast for a diff (a...b, default baseline...working tree)')
    .action(
      wrap(async (ctx, diff) => {
        const { forecastCommand } = await import('./commands/cloud.js');
        await forecastCommand(await repo(), ctx, diff as string | undefined);
      }),
    );

  return program;
}

/** Runs the CLI and returns the process exit code instead of exiting. */
export async function run(argv: string[]): Promise<number> {
  let ctx: Ctx | undefined;
  const program = buildProgram((c) => {
    ctx = c;
  });
  try {
    await program.parseAsync(argv, { from: 'user' });
    if (ctx?.json && ctx.output !== undefined)
      process.stdout.write(`${JSON.stringify(ctx.output, null, 2)}\n`);
    return ctx?.exitCode ?? ExitCode.Pass;
  } catch (err) {
    if (err instanceof CommanderError) return err.exitCode === 0 ? ExitCode.Pass : ExitCode.Usage;
    const msg = err instanceof Error ? err.message : String(err);
    if (ctx?.json)
      process.stdout.write(
        `${JSON.stringify({ error: msg, kind: err instanceof UsageError ? 'usage' : 'infrastructure' })}\n`,
      );
    process.stderr.write(`verctrl: ${msg}\n`);
    if (err instanceof UsageError) return ExitCode.Usage;
    if (err instanceof BudgetExceededError) return ExitCode.Infrastructure;
    return ExitCode.Infrastructure;
  }
}
