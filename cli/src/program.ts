import { existsSync } from 'node:fs';
import { ExitCode } from '@verctrl/core';
import { BudgetExceededError, fsCache, LlmClient, resolveModel } from '@verctrl/llm';
import { STARTER_RULES } from '@verctrl/rules';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { ciCommand } from './commands/ci.js';
import { compareCommand, evalCommand, showCommand } from './commands/eval.js';
import {
  findChanges,
  historyLog,
  historyStatus,
  type LogOptions,
  restore,
  showChange,
  stopRecording,
  undo,
  why,
} from './commands/history.js';
import { initCommand } from './commands/init.js';
import { logCommand } from './commands/log.js';
import { removeCommand } from './commands/remove.js';
import { rulesAdd, rulesList, rulesTest } from './commands/rules.js';
import {
  branchCommand,
  buildWorking,
  checkoutCommand,
  commitSnapshot,
  diffCommand,
  explainCommand,
  rollbackCommand,
  statusCommand,
} from './commands/snapshot.js';
import { summaryCommand } from './commands/summary.js';
import { incidentAdd, tracesImport, worldBuild, worldStatus } from './commands/world.js';
import { type Ctx, makeCtx } from './context.js';
import { applyDotenv } from './dotenv.js';
import { History } from './history.js';
import { CLI } from './name.js';
import { findRepo, initRepo, loadConfig, UsageError } from './repo.js';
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
    .description('Every change to your project: which AI made it, from which prompt, and what it changed.')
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
  const cwd = () => program.opts<{ cwd?: string }>().cwd ?? process.cwd();
  const repo = async () => {
    const r = await findRepo(cwd());
    applyDotenv(r);
    return r;
  };
  const judgeFor = async () => {
    const r = await repo();
    const cfg = await loadConfig(r);
    try {
      const { built } = await buildWorking(r);
      const m = resolveModel(cfg.eval.judge, 'judge', built.lock.model.provider, process.env, {
        model: built.lock.model.name,
        ...(built.baseUrl ? { base_url: built.baseUrl } : {}),
      });
      if (m.provider === 'fixture') {
        const { loadFixtureModels } = await import('./commands/eval.js');
        await loadFixtureModels(r);
      }
      return {
        client: new LlmClient({
          cache: fsCache(r.path('.verctrl', 'cache', 'llm')),
          guardHosts: true,
        }),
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
    .description('start recording this project: every prompt, the AI and model that got it, and what changed')
    .option('--force', 'look for the AI inside your app again, or set it up where none was found')
    .option('--name <agent>', 'name of the AI app, when there is one')
    .option('--no-connect', 'do not connect the AI coding tools on this machine')
    .option('--no-history', 'only set up the AI inside your app')
    .action(
      wrap(async (ctx, o) => initCommand(await initRepo(cwd()), ctx, o as Parameters<typeof initCommand>[2])),
    );
  program
    .command('log [file]')
    .description('every change, newest first: who made it, the prompt, and the files')
    .option('-n <count>', 'how many to show', count(), 20)
    .option('--changed', 'only what changed files, without questions and other prompts that changed none')
    // Up to 0.2.4 those were left out unless asked for.
    .addOption(new Option('--all').hideHelp())
    .option('--tool <name>', 'only the changes of one AI tool, for example claude')
    .option('--model <name>', 'only the changes of one model')
    .option('--since <when>', 'from a day (2026-12-27), today, yesterday, or how long ago: 5h, 3d, 2w')
    .option('--until <when>', 'up to a day or moment')
    .action(
      wrap(async (ctx, file, o) =>
        historyLog(await repo(), ctx, cwd(), file as string | undefined, o as LogOptions),
      ),
    );
  program
    .command('summary')
    .description(
      'how this project was built so far: which AI wrote the code, prompts, days, and what changed most',
    )
    .option('--since <when>', 'from a day (2026-12-27), today, yesterday, or how long ago: 5h, 3d, 2w')
    .option('--until <when>', 'up to a day or moment')
    .option('--tool <name>', 'only one AI tool, for example claude')
    .option('--model <name>', 'only one model')
    .action(wrap(async (ctx, o) => summaryCommand(await repo(), ctx, o as LogOptions)));
  program
    .command('find <words...>')
    .alias('search')
    .description('find a change by any words: in prompts, answers, commits, file names and changed lines')
    .option('-n <count>', 'how many to show', count(), 20)
    .option('--file <path>', 'only changes to one file')
    .option('--tool <name>', 'only the changes of one AI tool, for example claude')
    .option('--model <name>', 'only the changes of one model')
    .option('--since <when>', 'from a day (2026-12-27), today, yesterday, or how long ago: 5h, 3d, 2w')
    .option('--until <when>', 'up to a day or moment')
    .action(
      wrap(async (ctx, words, o) =>
        findChanges(await repo(), ctx, words as string[], o as LogOptions & { file?: string }, cwd()),
      ),
    );
  program
    .command('why <file:line>')
    .description('the prompt, AI and model behind a line (file:12, file:12-20) or a file')
    .action(wrap(async (ctx, target) => why(await repo(), ctx, cwd(), target as string)));
  program
    .command('undo <id>')
    .description('take one change back and keep everything after it')
    .option('--force', 'even while an AI tool is working')
    .action(wrap(async (ctx, id, o) => undo(await repo(), ctx, id as string, o as { force?: boolean })));
  program
    .command('restore <id> [file]')
    .description('put the project, or one file, back as it was right after a change')
    .option('--force', 'even while an AI tool is working')
    .action(
      wrap(async (ctx, id, file, o) =>
        restore(await repo(), ctx, cwd(), id as string, file as string | undefined, o as { force?: boolean }),
      ),
    );
  program
    .command('off')
    .description('stop recording the AI tools here, and keep what was recorded')
    .action(wrap(async (ctx) => stopRecording(await repo(), ctx)));
  program
    .command('remove')
    .description('take verCtrl out of this project: disconnect the AI tools and delete its history and files')
    .option('-y, --yes', 'do not ask first')
    .action(wrap(async (ctx, o) => removeCommand(await repo(), ctx, o as { yes?: boolean })));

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
    .description('what is being recorded, and what changed in the AI inside your app')
    .action(
      wrap(async (ctx) => {
        const r = await repo();
        const history = new History(r.root).exists ? historyStatus(r, ctx) : null;
        if (history && !existsSync(r.path('.verctrl', 'config.yaml'))) return ctx.result({ history });
        if (history) ctx.log('');
        await statusCommand(r, ctx);
        if (history) ctx.result({ ...(ctx.output as object), history });
      }),
    );
  program
    .command('versions')
    .description('every version of your app: its model, what changed, who changed it, and how it did')
    .option('--models', 'only the versions that changed a model')
    .option('-n <count>', 'how many versions to show', count(), 20)
    .action(wrap(async (ctx, o) => logCommand(await repo(), ctx, o as { models?: boolean; n?: number })));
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
    .option('--model <model>', 'try another model without changing your code, for example openai/<model>')
    .option('--budget <usd>', 'model spend cap for this run', usd)
    .option('--concurrency <n>', 'parallel scenarios', count())
    .option('--dry-run', 'print episodes, estimated model calls and cost, then exit')
    .option('--ci', 'non-interactive: no progress, no colour')
    .option('--push', `upload the run to verCtrl cloud (needs ${CLI} login or VERCTRL_TOKEN)`)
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
    .command('compare <models...>')
    .description('rehearse your app as it is now on other models, and show how each one did')
    .option('--episodes <n>', 'scenarios to sample', count())
    .option('--seed <s>', 'sampling and run seed', count(0))
    .addOption(new Option('--noise <mode>', 'noise baseline').choices(['full', 'sample', 'off']))
    .option('--budget <usd>', 'model spend cap for each model', usd)
    .option('--concurrency <n>', 'parallel scenarios', count())
    .option('--dry-run', 'print estimated model calls and cost for each model, then exit')
    .action(
      wrap(async (ctx, models, o) =>
        compareCommand(await repo(), ctx, models as string[], o as Parameters<typeof compareCommand>[3]),
      ),
    );

  program
    .command('ci')
    .description('add the merge check to this project, and share its situations with it')
    .argument('<host>', 'github or gitlab')
    .action(
      wrap(async (ctx, host) => {
        if (host !== 'github' && host !== 'gitlab')
          throw new UsageError(
            `${CLI} ci github, or ${CLI} ci gitlab. Another CI: https://verctrl.com/docs/ci`,
          );
        await ciCommand(await repo(), ctx, host);
      }),
    );

  program
    .command('show [id]')
    .description(
      'one change with its full prompt and every line, or the report of a rehearsal (default: the last one)',
    )
    .option('--worse', 'worse episodes with before and after')
    .action(
      wrap(async (ctx, run, o) =>
        /^[0-9a-f]{4,40}$/i.test(String(run ?? ''))
          ? showChange(await repo(), ctx, run as string, {})
          : showCommand(await repo(), ctx, run as string | undefined, o as { worse?: boolean }),
      ),
    );

  const incident = program.command('incident').description('turn episodes into permanent scenarios');
  incident
    .command('add <id>')
    .description(`keep a failure as a permanent test: the id shown by ${CLI} show --worse`)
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
