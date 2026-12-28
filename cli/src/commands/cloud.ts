import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ExitCode, type Provider, Rule } from '@verctrl/core';
import type { Ctx } from '../context.js';
import { CLI } from '../name.js';
import { loadConfig, loadRules, type Repo, readJsonl, saveRules, UsageError, writeJsonl } from '../repo.js';
import {
  type BuildOptions,
  buildSnapshot,
  configAt,
  resolveSource,
  withCode,
  workingTree,
} from '../snapshot.js';
import { currentLock } from './snapshot.js';
import { paths, readWorldLock } from './world.js';

const CLIENT_ID = 'verctrl-cli';
const KEYCHAIN = { service: 'verctrl', account: 'default' };

export const apiUrl = () => (process.env.VERCTRL_API_URL ?? 'https://api.verctrl.com').replace(/\/+$/, '');
const credPath = () =>
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'verctrl', 'credentials.json');

interface Creds {
  api_url: string;
  token: string;
  email?: string;
}

/** The OS keychain when available (optional dependency), else a 0600 file (SPEC section 15). */
async function keychain(): Promise<{ get(): string | null; set(v: string): void; del(): void } | null> {
  if (process.env.VERCTRL_NO_KEYCHAIN) return null;
  try {
    const { Entry } = (await import('@napi-rs/keyring')) as {
      Entry: new (
        s: string,
        a: string,
      ) => { getPassword(): string | null; setPassword(v: string): void; deletePassword(): boolean };
    };
    const e = new Entry(KEYCHAIN.service, KEYCHAIN.account);
    e.getPassword();
    return { get: () => e.getPassword(), set: (v) => e.setPassword(v), del: () => void e.deletePassword() };
  } catch {
    return null;
  }
}

async function saveCreds(c: Creds): Promise<string> {
  const kc = await keychain();
  if (kc) {
    kc.set(JSON.stringify(c));
    return 'the OS keychain';
  }
  const p = credPath();
  await mkdir(dirname(p), { recursive: true, mode: 0o700 });
  await writeFile(p, JSON.stringify(c, null, 2), { mode: 0o600 });
  await chmod(p, 0o600);
  return p;
}

async function loadCreds(): Promise<Creds | null> {
  if (process.env.VERCTRL_TOKEN) return { api_url: apiUrl(), token: process.env.VERCTRL_TOKEN };
  const kc = await keychain();
  const raw = kc?.get() ?? (existsSync(credPath()) ? await readFile(credPath(), 'utf8') : null);
  return raw ? (JSON.parse(raw) as Creds) : null;
}

async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Promise<T> {
  const creds = init.token ? null : await loadCreds();
  const token = init.token ?? creds?.token;
  const base = creds?.api_url ?? apiUrl();
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  }).catch((e: unknown) => {
    throw new Error(`cannot reach ${base}: ${e instanceof Error ? e.message : String(e)}`);
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (res.status === 401)
    throw new UsageError(
      `not logged in, or the token expired: run \`${CLI} login\` (in CI set VERCTRL_TOKEN to a project API key)`,
    );
  if (!res.ok) throw new Error(String(data.error_description ?? data.error ?? `HTTP ${res.status}`));
  return data as T;
}

function openBrowser(url: string) {
  if (!process.stdout.isTTY || process.env.CI) return;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  try {
    spawn(cmd, [url], { stdio: 'ignore', detached: true, shell: process.platform === 'win32' }).unref();
  } catch {
    // the URL is printed anyway
  }
}

/** `verctrl login`: OAuth device authorization flow (SPEC section 15). */
export async function loginCommand(ctx: Ctx): Promise<void> {
  const code = await api<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete?: string;
    interval?: number;
    expires_in?: number;
  }>('/v1/auth/device/code', {
    body: { client_id: CLIENT_ID },
    token: '',
  });
  ctx.log(`Your code: ${ctx.c.bold(code.user_code)}`);
  ctx.log(`Confirm it at ${code.verification_uri_complete ?? code.verification_uri}`);
  if (process.env.VERCTRL_LOGIN_CODE_FILE)
    await writeFile(process.env.VERCTRL_LOGIN_CODE_FILE, code.user_code);
  openBrowser(code.verification_uri_complete ?? code.verification_uri);
  let interval = (code.interval ?? 5) * 1000;
  const deadline = Date.now() + (code.expires_in ?? 900) * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval));
    const res = await fetch(`${apiUrl()}/v1/auth/device/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: code.device_code,
        client_id: CLIENT_ID,
      }),
    });
    const body = (await res.json()) as { access_token?: string; error?: string };
    if (body.access_token) {
      const me = await api<{ user?: { email?: string } }>('/v1/me', { token: body.access_token });
      const where = await saveCreds({
        api_url: apiUrl(),
        token: body.access_token,
        ...(me.user?.email ? { email: me.user.email } : {}),
      });
      ctx.log(`Logged in as ${me.user?.email ?? 'you'}. Token stored in ${where}.`);
      ctx.result({ email: me.user?.email ?? null, stored_in: where });
      return;
    }
    if (body.error === 'slow_down') interval += 5000;
    else if (body.error === 'access_denied') throw new UsageError('the login was denied in the browser');
    else if (body.error === 'expired_token') break;
  }
  throw new UsageError(`the code expired before it was confirmed: run ${CLI} login again`);
}

export async function logoutCommand(ctx: Ctx): Promise<void> {
  const creds = await loadCreds();
  if (creds && !process.env.VERCTRL_TOKEN)
    await api('/v1/auth/sign-out', { method: 'POST', body: {} }).catch(() => undefined);
  (await keychain())?.del();
  await rm(credPath(), { force: true });
  ctx.log('Logged out.');
  ctx.result({ logged_out: true });
}

export async function whoamiCommand(ctx: Ctx): Promise<void> {
  const me = await api<{
    kind: string;
    user?: { email: string };
    org: string;
    role?: string;
    orgs?: { id: string; name: string; role: string }[];
    project?: string;
  }>('/v1/me');
  if (me.kind === 'api_key') ctx.log(`project API key for project ${me.project} in org ${me.org}`);
  else ctx.log(`${me.user?.email} in ${me.orgs?.find((o) => o.id === me.org)?.name ?? me.org} (${me.role})`);
  ctx.result(me);
}

/** The commit and pull or merge request, from GitHub Actions or GitLab CI (SPEC 17). */
export async function vcsFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const calibration_max = env.VERCTRL_CALIBRATION_MAX ? Number(env.VERCTRL_CALIBRATION_MAX) : null;
  if (env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY && env.GITHUB_SHA) {
    let sha = env.GITHUB_SHA;
    let pr: number | null = null;
    if (env.GITHUB_EVENT_PATH && /^pull_request/.test(env.GITHUB_EVENT_NAME ?? '')) {
      // On pull requests GITHUB_SHA is a merge commit; checks belong on the head commit.
      const ev = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8').catch(() => '{}')) as {
        pull_request?: { number: number; head: { sha: string } };
      };
      if (ev.pull_request) {
        sha = ev.pull_request.head.sha;
        pr = ev.pull_request.number;
      }
    }
    return {
      provider: 'github' as const,
      repo: env.GITHUB_REPOSITORY,
      sha,
      pr,
      base_url: null,
      calibration_max,
    };
  }
  if (env.GITLAB_CI === 'true' && env.CI_PROJECT_PATH && env.CI_COMMIT_SHA) {
    return {
      provider: 'gitlab' as const,
      repo: env.CI_PROJECT_PATH,
      sha: env.CI_COMMIT_SHA,
      pr: env.CI_MERGE_REQUEST_IID ? Number(env.CI_MERGE_REQUEST_IID) : null,
      base_url: env.CI_SERVER_URL ?? null,
      calibration_max,
    };
  }
  return null;
}

async function latestRun(repo: Repo, ref?: string): Promise<string> {
  const dir = repo.path('.verctrl', 'runs');
  const runs = existsSync(dir) ? (await readdir(dir)).sort() : [];
  const id = ref ? runs.find((r) => r === ref || r.endsWith(ref)) : runs.at(-1);
  if (!id) throw new UsageError(ref ? `no run ${ref}` : `no runs to push: run ${CLI} eval first`);
  return join(dir, id);
}

/** `verctrl push [run]`: uploads a local run for a hosted report (and snapshots; scenarios only with --world). */
export async function pushCommand(
  repo: Repo,
  ctx: Ctx,
  run: string | undefined,
  o: { ci?: boolean; world?: boolean; share?: boolean; project?: string },
): Promise<void> {
  const creds = await loadCreds();
  if (!creds) throw new UsageError(`not logged in: run \`${CLI} login\`, or set VERCTRL_TOKEN with --ci`);
  const dir = await latestRun(repo, run);
  const report = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8')) as {
    run_id: string;
    agent: string;
    baseline: { lock: string; ref?: string };
    candidate: { lock: string; model?: string };
  };
  const episodes = existsSync(join(dir, 'episodes.jsonl'))
    ? await readFile(join(dir, 'episodes.jsonl'), 'utf8')
    : undefined;
  const config = await withCode(repo, await loadConfig(repo));
  const rules = await loadRules(repo);
  // The snapshot that was rehearsed: on today's model, on the one in agent.lock (CI), or on the one being tried.
  const lock = await currentLock(repo);
  const [provider, ...name] = (report.candidate.model ?? '').split('/');
  const tries: BuildOptions[] = [
    {},
    { prefer: 'lock' },
    { model: { provider: provider as Provider, name: name.join('/') } },
  ];
  let cand = await buildSnapshot(workingTree(repo), config, rules, lock);
  for (const t of tries) {
    if (cand.hash === report.candidate.lock) break;
    if (t.model && !name.length) break;
    const b = await buildSnapshot(workingTree(repo), config, rules, lock, t);
    if (b.hash === report.candidate.lock) cand = b;
  }
  const spec = (s: typeof cand) => ({
    provider: s.lock.model.provider,
    model: s.lock.model.name,
    params: s.lock.model.params,
    system: s.system,
    tools: s.tools,
    knowledge: s.knowledge.slice(0, 200_000),
  });
  let baseline: { hash: string; lock: unknown; spec: unknown } | undefined;
  try {
    const b = await resolveSource(repo, report.baseline.ref ?? report.baseline.lock);
    if (b.lock) {
      const built = await buildSnapshot(b.source, await configAt(b.source, config), rules, b.lock, {
        prefer: 'lock',
      });
      baseline = { hash: report.baseline.lock, lock: b.lock, spec: spec(built) };
    }
  } catch {
    // the baseline snapshot is optional
  }
  const w = o.world ? await readWorldLock(repo) : null;
  const scenarios =
    o.world && existsSync(paths(repo).scenarios) ? await readFile(paths(repo).scenarios, 'utf8') : undefined;
  const what = [
    'the report',
    episodes ? 'its episodes' : '',
    'the two snapshots (prompt text, tool schemas, model)',
    w ? `world ${w.world} with ${scenarios ? 'its masked scenarios' : 'no scenarios'}` : '',
  ]
    .filter(Boolean)
    .join(', ');
  ctx.log(ctx.c.dim(`uploading to ${creds.api_url}: ${what}`));
  const project = o.project ?? process.env.VERCTRL_PROJECT ?? config.agent;
  const vcs = await vcsFromEnv();
  const out = await api<{
    run_id: string;
    report_url: string;
    verdict: { blocked: boolean };
    posted?: string[];
  }>('/v1/runs', {
    body: {
      project,
      ...(vcs ? { vcs } : {}),
      report,
      ...(episodes ? { episodes } : {}),
      ...(baseline ? { baseline } : {}),
      candidate: { hash: cand.hash, lock: cand.lock, spec: spec(cand) },
      ...(w
        ? { world: { world_id: w.world, lock: w, rules: rules.rules, ...(scenarios ? { scenarios } : {}) } }
        : {}),
    },
  });
  ctx.log(`pushed ${report.run_id} → ${out.report_url}`);
  if (out.posted?.length) ctx.log(ctx.c.dim(`  posted: ${out.posted.join(', ')}`));
  let share: string | undefined;
  if (o.share) {
    const s = await api<{ url: string }>(`/v1/runs/${out.run_id}/share`, { method: 'POST', body: {} });
    share = s.url;
    ctx.log(`share link: ${s.url}`);
  }
  ctx.result({ ...out, ...(share ? { share_url: share } : {}) });
  if (o.ci && out.verdict.blocked) ctx.exit(ExitCode.Blocked);
}

/** `verctrl rules pull`: writes the rules an admin approved to .verctrl/rules.yaml (SPEC 17). */
export async function rulesPullCommand(repo: Repo, ctx: Ctx, o: { project?: string }): Promise<void> {
  const config = await loadConfig(repo);
  const project = o.project ?? process.env.VERCTRL_PROJECT ?? config.agent;
  const { rules } = await api<{ rules: { rule: Rule }[] }>(
    `/v1/projects/${encodeURIComponent(project)}/rules?status=approved`,
  );
  const file = await loadRules(repo);
  const added: string[] = [];
  for (const { rule } of rules) {
    if (
      file.rules.some(
        (r) => r.id === rule.id || r.text.trim().toLowerCase() === rule.text.trim().toLowerCase(),
      )
    )
      continue;
    file.rules.push(Rule.parse(rule));
    added.push(rule.id);
  }
  await saveRules(repo, file);
  ctx.log(
    added.length
      ? `added ${added.length} approved rule${added.length === 1 ? '' : 's'}: ${added.join(', ')}`
      : 'rules are up to date',
  );
  ctx.result({ added });
}

/** `verctrl suite pull`: the team's shared incidents become local permanent scenarios. */
export async function suitePullCommand(repo: Repo, ctx: Ctx, o: { project?: string }): Promise<void> {
  const config = await loadConfig(repo);
  const project = o.project ?? process.env.VERCTRL_PROJECT ?? config.agent;
  const { incidents } = await api<{ incidents: { scenario_id: string; trace: { id: string } }[] }>(
    `/v1/projects/${encodeURIComponent(project)}/incidents`,
  );
  const existing = new Map((await readJsonl<{ id: string }>(paths(repo).incidents)).map((t) => [t.id, t]));
  for (const i of incidents) existing.set(i.trace.id, i.trace);
  await writeJsonl(paths(repo).incidents, [...existing.values()]);
  ctx.log(
    `${incidents.length} shared incident${incidents.length === 1 ? '' : 's'} pulled. Run ${CLI} world build to include them.`,
  );
  ctx.result({ pulled: incidents.length });
}

/** `verctrl incident add <id> --share`: also adds the incident to the team's shared suite. */
export async function shareIncident(
  repo: Repo,
  ctx: Ctx,
  traceId: string,
  o: { project?: string },
): Promise<void> {
  const config = await loadConfig(repo);
  const trace = (
    await readJsonl<{ id: string; metadata?: { scenario?: string } }>(paths(repo).incidents)
  ).find((t) => t.id === traceId);
  if (!trace) throw new UsageError(`no local incident ${traceId}`);
  await api('/v1/incidents', {
    body: {
      project: o.project ?? process.env.VERCTRL_PROJECT ?? config.agent,
      scenario_id: trace.metadata?.scenario ?? trace.id,
      trace,
    },
  });
  ctx.log('shared with your team');
}

export interface ForecastItem {
  rule_class: string;
  rate: number;
  level: 'high' | 'medium' | 'low';
  source: string;
}

/** Fetches the break forecast for a set of change types (only enums leave the machine). */
export async function fetchForecast(
  changes: unknown[],
): Promise<{ items: ForecastItem[]; hidden: number; based_on_reference_runs: boolean }> {
  return api('/v1/forecast', { body: { change_types: changes } });
}

/** `verctrl forecast [a...b]`: the break forecast for a diff, before anything runs (SPEC 18). */
export async function forecastCommand(repo: Repo, ctx: Ctx, diff: string | undefined): Promise<void> {
  const { diffCommand } = await import('./snapshot.js');
  let captured: unknown;
  const quiet = {
    ...ctx,
    log: () => undefined,
    result: (v: unknown) => {
      captured = v;
    },
  } as Ctx;
  const spec = diff ?? 'HEAD...working';
  await diffCommand(repo, quiet, spec);
  const changes = (captured as { change_types: unknown[] }).change_types;
  if (!changes.length) {
    ctx.log('no changes between the two snapshots: nothing to forecast');
    ctx.result({ items: [] });
    return;
  }
  const fc = await fetchForecast(changes);
  ctx.log(
    `break forecast for ${changes.map((c) => (c as { type: string; size?: string }).type + ((c as { size?: string }).size ? `:${(c as { size?: string }).size}` : '')).join(', ')}`,
  );
  for (const i of fc.items) {
    const lvl = i.level === 'high' ? ctx.c.worse(i.level) : i.level;
    ctx.log(
      `  ${i.rule_class.padEnd(22)}${lvl.padEnd(i.level === 'high' && ctx.color ? 18 : 8)}${ctx.c.dim(`${(i.rate * 100).toFixed(0)}%`)}`,
    );
  }
  if (fc.hidden) ctx.log(ctx.c.dim(`  ${fc.hidden} more risks on Pro and Team`));
  if (fc.based_on_reference_runs) ctx.log(ctx.c.dim('  based on reference runs'));
  ctx.result(fc);
}
