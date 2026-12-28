import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Ctx } from '../context.js';
import { History } from '../history.js';
import { CLI } from '../name.js';
import { type Repo, UsageError } from '../repo.js';
import { disconnect, forgetPrivate, isConnected, TOOLS } from '../tools.js';
import { SHARED } from './ci.js';
import { GITIGNORE } from './init.js';
import { WRITTEN_BY_CI } from './snapshot.js';

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The checks that `verctrl ci` wrote. They are shared with a team, so they are named and left alone. */
function checks(root: string): string[] {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' });
  const dir = join(top.status === 0 ? top.stdout.trim() : root, '.github', 'workflows');
  return (existsSync(dir) ? readdirSync(dir) : [])
    .filter((f) => /^verctrl.*\.yml$/.test(f) && readFileSync(join(dir, f), 'utf8').startsWith(WRITTEN_BY_CI))
    .map((f) => `.github/workflows/${f}`);
}

/** Takes verCtrl out of a project: its connections, its history and its files. Nothing of the project itself. */
export async function removeCommand(
  repo: Repo,
  ctx: Ctx,
  opts: { yes?: boolean },
  ask: (question: string) => Promise<string> = person,
): Promise<void> {
  const h = new History(repo.root);
  const locks = ['agent.lock', 'world.lock'].filter((f) => {
    const p = repo.path(f);
    return existsSync(p) && readFileSync(p, 'utf8').startsWith(`# ${f}: written by verctrl`);
  });
  const files = [...(existsSync(repo.dir) ? ['.verctrl'] : []), ...locks];
  const on = TOOLS.filter((t) => isConnected(repo.root, t)).map((t) => t.name);
  if (!files.length && !on.length) {
    ctx.log(`verCtrl is not in ${repo.root}: there is nothing to remove`);
    ctx.result({ removed: [], disconnected: [] });
    return;
  }

  const recorded = h.exists ? h.changes().filter((c) => c.kind !== 'start').length : 0;
  const before = h.exists ? h.imported().length : 0;
  const tracked = files.length
    ? spawnSync('git', ['ls-files', '--', ...files], { cwd: repo.root, encoding: 'utf8' })
        .stdout.split('\n')
        .filter(Boolean)
    : [];
  ctx.log(ctx.c.bold(`Remove verCtrl from ${repo.root}`));
  if (h.exists)
    ctx.log(
      `  deletes     the history${recorded + before ? `: ${plural(recorded, 'recorded change')}${before ? ` and ${before} from before` : ''}, with their prompts` : ''}. This cannot be undone`,
    );
  if (files.length)
    ctx.log(`  deletes     ${files.map((f) => (f === '.verctrl' ? '.verctrl/' : f)).join(', ')}`);
  if (tracked.length)
    ctx.log(
      `              ${plural(tracked.length, 'file')} of these ${tracked.length === 1 ? 'is' : 'are'} in your git, which keeps the committed versions`,
    );
  if (on.length) ctx.log(`  disconnects ${on.join(', ')}`);
  ctx.log('  keeps       your code, your git history, and the other settings of your AI tools');
  ctx.log(ctx.c.dim(`To stop recording and keep the history: ${CLI} off`));

  if (!opts.yes) {
    if (ask === person && (ctx.json || !process.stdin.isTTY || !process.stdout.isTTY))
      throw new UsageError(
        'nothing was removed: nobody is here to confirm it. To go ahead without asking, add --yes',
      );
    const answer = await ask('\nType remove to go ahead: ');
    if (answer.trim().toLowerCase() !== 'remove') {
      ctx.log('nothing was removed');
      ctx.result({ removed: [], disconnected: [] });
      return;
    }
  }

  // The connections go first: a tool must never be left starting a recorder that is not there.
  const disconnected = disconnect(repo.root);
  forgetPrivate(repo.root);
  for (const f of files) rmSync(repo.path(f), { recursive: true, force: true, maxRetries: 3 });
  const gi = repo.path('.gitignore');
  if (existsSync(gi)) {
    const had = readFileSync(gi, 'utf8');
    const ours = ['# verCtrl local state', ...GITIGNORE, ...SHARED];
    const next = had
      .split('\n')
      .filter((l) => !ours.includes(l.trim()))
      .join('\n');
    if (next !== had) {
      if (next.trim()) writeFileSync(gi, next);
      else rmSync(gi);
    }
  }

  ctx.log(ctx.c.bold('\nverCtrl is removed from this project'));
  if (disconnected.length)
    ctx.log('  restart the AI tools that are open in it, so that they forget the connection');
  if (tracked.length) ctx.log('  the removal is not committed: see git status');
  for (const f of checks(repo.root))
    ctx.log(
      ctx.c.worse(`  ${f} still runs verCtrl on your pull requests: delete it if you do not want that`),
    );
  ctx.log(
    ctx.c.dim(
      CLI === 'verctrl'
        ? '  the command itself is still installed. When no project needs it: npm uninstall -g verctrl'
        : '  you started it with npx, so nothing is installed',
    ),
  );
  ctx.result({ removed: files, disconnected });
}

async function person(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // Ctrl-D closes the question without an answer.
    return await Promise.race([
      rl.question(question),
      new Promise<string>((done) => rl.once('close', () => done(''))),
    ]);
  } finally {
    rl.close();
  }
}
