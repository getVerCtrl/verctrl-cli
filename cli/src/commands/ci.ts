import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Provider } from '@verctrl/core';
import { hostAllowed, keyNameFor } from '@verctrl/llm';
import { parseDocument } from 'yaml';
import type { Ctx } from '../context.js';
import { CLI } from '../name.js';
import { git, loadConfig, type Repo, UsageError, writeFileEnsured } from '../repo.js';
import { buildWorking, WRITTEN_BY_CI } from './snapshot.js';
import { loadScenarios } from './world.js';

const KEYS: Record<Provider, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  google: ['GEMINI_API_KEY'],
  'openai-compatible': ['OPENAI_API_KEY'],
  fixture: [],
};

const github = (
  keys: string[],
  folder: string,
  allow: string[],
) => `${WRITTEN_BY_CI} Rehearses every pull request and fails when a change breaks one of your rules.
name: verctrl
on: pull_request
permissions: { contents: read }
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with: { fetch-depth: 0 }
      - uses: getVerCtrl/check@v1
        with: { gate: no-regressions${folder ? `, world: ${JSON.stringify(folder)}` : ''} }
${keys.length || allow.length ? `        env:\n${[...keys.map((k) => `          ${k}: \${{ secrets.${k} }}`), ...(allow.length ? [`          VERCTRL_ALLOW_HOST: ${allow.join(',')}`] : [])].join('\n')}\n` : ''}`;

const gitlab = (
  folder: string,
  allow: string[],
) => `${WRITTEN_BY_CI} Rehearses every merge request and fails when a change breaks one of your rules.
# Include it from .gitlab-ci.yml:   include: { local: ${folder ? `${folder}/` : ''}.verctrl/gitlab-ci.yml }
verctrl:
  image: node:22
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  variables: { GIT_DEPTH: "0"${allow.length ? `, VERCTRL_ALLOW_HOST: "${allow.join(',')}"` : ''} }
  script:
    - git fetch origin "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME:refs/remotes/origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"
${folder ? `    - cd ${JSON.stringify(folder)}\n` : ''}    - npx --yes verctrl@latest eval --ci
  artifacts:
    when: always
    paths: ["${folder ? `${folder}/` : ''}.verctrl/runs/"]
`;

const IGNORED = '.verctrl/scenarios/';
export const SHARED = ['.verctrl/scenarios/*', '!.verctrl/scenarios/scenarios.jsonl'];

/** Lets git see scenarios.jsonl, and nothing else in its folder (tokens.jsonl holds what was masked). */
async function shareScenarios(repo: Repo): Promise<void> {
  const cfg = repo.path('.verctrl', 'config.yaml');
  const doc = parseDocument(await readFile(cfg, 'utf8'));
  if (doc.getIn(['scenarios', 'commit']) !== true) {
    doc.setIn(['scenarios', 'commit'], true);
    await writeFileEnsured(cfg, doc.toString({ lineWidth: 0 }));
  }
  const gi = repo.path('.gitignore');
  const lines = existsSync(gi) ? (await readFile(gi, 'utf8')).split('\n') : [];
  const kept = lines.filter((l) => !SHARED.includes(l.trim()));
  const at = kept.findIndex((l) => l.trim() === IGNORED);
  if (at >= 0) kept.splice(at, 1, ...SHARED);
  else {
    if (kept.at(-1) === '') kept.pop();
    kept.push(...SHARED, '');
  }
  await writeFileEnsured(gi, kept.join('\n'));
}

export async function ciCommand(repo: Repo, ctx: Ctx, host: 'github' | 'gitlab'): Promise<void> {
  if (!repo.git) throw new UsageError('a merge check needs a git repository: run git init first');
  const config = await loadConfig(repo);
  const { built } = await buildWorking(repo);
  const folder = (await git(repo.root, ['rev-parse', '--show-prefix'])).replace(/\/$/, '');
  const top = await git(repo.root, ['rev-parse', '--show-toplevel']);
  const roles = [config.eval.judge?.provider, config.eval.counterparty?.provider].filter((p) => !!p);
  const urls = [built.baseUrl, config.eval.judge?.base_url, config.eval.counterparty?.base_url];
  const hosts = [...new Set(urls.flatMap((u) => (u && URL.canParse(u) ? [new URL(u).hostname] : [])))];
  const service = keyNameFor(built.baseUrl);
  const keys = [
    ...new Set([
      ...(service ? [service] : KEYS[built.lock.model.provider]),
      ...roles.flatMap((p) => KEYS[p as Provider]),
    ]),
  ];
  // An address of your own needs your word in the job too.
  const allow = hosts.filter((h) => !hostAllowed(`https://${h}`, {}));
  // GitHub reads workflows from the top of the repository only.
  const name = folder ? `verctrl-${folder.replaceAll('/', '-')}.yml` : 'verctrl.yml';
  const file =
    host === 'github' ? join(top, '.github', 'workflows', name) : repo.path('.verctrl', 'gitlab-ci.yml');
  const shown = file.slice(top.length + 1);
  if (existsSync(file)) ctx.log(`${shown} is already there: left as it is`);
  else {
    await writeFileEnsured(file, host === 'github' ? github(keys, folder, allow) : gitlab(folder, allow));
    ctx.log(`${ctx.c.bold(`wrote ${shown}`)}`);
  }
  await shareScenarios(repo);
  const n = (await loadScenarios(repo)).length;
  ctx.log(
    `the check needs your situations: .verctrl/scenarios/scenarios.jsonl (${n}) is now part of the project`,
  );
  ctx.log(
    ctx.c.worse(
      '  names, emails, phone numbers and other personal details are masked in it, but the conversations are readable by anyone who can read this repository. Look through it first, above all if the repository is public',
    ),
  );
  ctx.log('');
  ctx.log('next:');
  if (!n) ctx.log(`  ${CLI} traces import <file|dir> && ${CLI} world build`);
  if (keys.length)
    ctx.log(
      `  add ${keys.join(' and ')} as a secret of the repository (${host === 'github' ? 'Settings, Secrets and variables, Actions' : 'Settings, CI/CD, Variables'})`,
    );
  if (host === 'gitlab')
    ctx.log(
      `  add to .gitlab-ci.yml:  include: { local: ${folder ? `${folder}/` : ''}.verctrl/gitlab-ci.yml }`,
    );
  ctx.log(
    `  ${folder ? `cd ${JSON.stringify(join(top, folder))} && ` : ''}${CLI} commit -m "Add the verCtrl check" && git push`,
  );
  ctx.log(
    host === 'github'
      ? '  after its first run, make "check" a required status check in the branch protection rules, so a failed check blocks the merge'
      : '  turn on "Pipelines must succeed" in Settings, Merge requests, so a failed check blocks the merge',
  );
  if (config.runtime.kind === 'http')
    ctx.log(
      ctx.c.worse(
        `  your app runs as a server: add a step before the check that installs its packages (for example npm ci), and any variables it needs`,
      ),
    );
  ctx.result({ host, file: shown, secrets: keys, scenarios: n });
}
