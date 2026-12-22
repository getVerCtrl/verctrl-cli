import { existsSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { stringify } from 'yaml';
import type { Ctx } from '../context.js';
import { loadRules, type Repo, writeFileEnsured } from '../repo.js';
import { parseToolFile, workingTree } from '../snapshot.js';
import { findInSource, isSourceFile } from '../source-values.js';
import { commitSnapshot } from './snapshot.js';

const GITIGNORE = ['.verctrl/scenarios/', '.verctrl/blobs/', '.verctrl/cache/', '.verctrl/runs/'];

interface Detected {
  prompt: string[];
  tools: string[];
  knowledge: { path: string }[];
  context: string[];
  deps?: string;
  provider: 'anthropic' | 'openai' | 'google' | 'openai-compatible';
  runtime: 'anthropic-tools' | 'openai-chat' | 'http';
  traces?: { format: 'otel' | 'langfuse' | 'langsmith' | 'chat'; path: string };
  todo: string[];
  mcp: string[];
  /** A model name written in the code, when there is one. */
  model?: { name: string; file: string; line: number };
  /** Where in the code the prompt and tools were found (for the log). */
  inCode: { prompt: boolean; tools: boolean };
}

/** Detects prompts, tool schemas, model config, knowledge, policies and dependency lockfiles (SPEC section 8). */
export async function detect(repo: Repo): Promise<Detected> {
  const src = workingTree(repo);
  const todo: string[] = [];
  const all = await src.list('**/*');
  const visible = all.filter(
    (f) =>
      !f.startsWith('.verctrl/') &&
      !/(^|\/)(dist|build|coverage|\.next|vendor|test|tests|__tests__|fixtures)\//.test(f),
  );

  const prompt = visible.filter(
    (f) =>
      /\.prompt\.(md|txt)$/i.test(f) ||
      /^(prompts?|instructions)\/.+\.(md|txt)$/i.test(f) ||
      /(^|\/)system(_prompt)?\.(md|txt)$/i.test(f),
  );
  const toolCandidates = visible.filter((f) => /\.(json|ya?ml)$/i.test(f) && /(^|\/)tools?\//i.test(f));
  const tools: string[] = [];
  for (const f of toolCandidates) if (parseToolFile((await src.read(f)) ?? '', f).length) tools.push(f);
  const mcp = visible.filter((f) => /(^|\/)\.?mcp\.json$/i.test(f));
  const knowledgeDirs = ['data', 'knowledge', 'kb', 'catalogue', 'catalog'].filter((d) =>
    visible.some((f) => f.startsWith(`${d}/`)),
  );
  const context = visible.filter((f) => /^(policies|policy|context)\/.+\.(md|txt)$/i.test(f));
  const deps = [
    'pnpm-lock.yaml',
    'package-lock.json',
    'yarn.lock',
    'bun.lockb',
    'uv.lock',
    'poetry.lock',
    'requirements.txt',
    'Pipfile.lock',
    'go.sum',
    'Cargo.lock',
  ].find((f) => existsSync(repo.path(f)));

  let provider: Detected['provider'] = 'anthropic';
  let runtime: Detected['runtime'] = 'anthropic-tools';
  const manifests = `${(await src.read('package.json')) ?? ''}\n${(await src.read('requirements.txt')) ?? ''}\n${(await src.read('pyproject.toml')) ?? ''}`;
  const hasAnthropic = /@anthropic-ai\/sdk|["'\s]anthropic["'\s=>]/.test(manifests);
  const hasOpenai = /["'\s]openai["'\s=>@]/.test(manifests);
  const hasServer = /"(express|fastify|hono|koa)"|"agent:serve"|flask|fastapi|uvicorn/.test(manifests);
  if (hasOpenai && !hasAnthropic) {
    provider = 'openai';
    runtime = 'openai-chat';
  }
  if (hasServer) {
    runtime = 'http';
    todo.push(
      'runtime.start and runtime.turn_url: the command that starts your agent server and its turn endpoint (see docs/CLI.md, http runtime)',
    );
  }
  // Most agents keep the prompt and the tool list in code: read them where they are (path#name).
  const code: { path: string; text: string }[] = [];
  for (const f of visible.filter(isSourceFile).slice(0, 400)) {
    const text = await src.read(f);
    if (text && text.length < 400_000) code.push({ path: f, text });
  }
  const found = findInSource(code);
  const inCode = { prompt: false, tools: false };
  if (!prompt.length && found.prompts.length) {
    // The longest one is the system prompt; others (if any) are listed for the developer to add.
    const sorted = [...found.prompts].sort((a, b) => b.chars - a.chars);
    prompt.push((sorted[0] as { ref: string }).ref);
    inCode.prompt = true;
    if (sorted.length > 1)
      todo.push(
        `components.prompt: also found ${sorted
          .slice(1)
          .map((p) => p.ref)
          .join(', ')}; add any that are part of the system prompt`,
      );
  }
  if (!tools.length && found.tools.length) {
    tools.push(...found.tools.map((t) => t.ref));
    inCode.tools = true;
  }
  if (!prompt.length)
    todo.push(
      'components.prompt: the system prompt, as a file (prompts/system.md) or a constant in your code (src/agent.ts#SYSTEM_PROMPT)',
    );
  if (!tools.length)
    todo.push(
      'components.tools: your tool definitions, as JSON files or a constant in your code (src/agent.ts#tools)',
    );
  if (mcp.length)
    todo.push(
      `MCP config found (${mcp.join(', ')}): list the MCP tools' schemas under components.tools so they are pinned`,
    );

  let traces: Detected['traces'];
  const traceFile = visible.find((f) => /^traces?\//i.test(f));
  if (traceFile)
    traces = {
      format: /\.csv$/i.test(traceFile) ? 'chat' : 'chat',
      path: traceFile.split('/')[0] ?? 'traces',
    };

  return {
    prompt,
    tools: tools.length
      ? [
          ...new Set(
            tools.map((t) =>
              t.includes('#') || !t.includes('/')
                ? t
                : `${t.slice(0, t.lastIndexOf('/'))}/*${t.slice(t.lastIndexOf('.'))}`,
            ),
          ),
        ]
      : [],
    knowledge: knowledgeDirs.map((d) => ({ path: `${d}/` })),
    context: [
      ...new Set(context.map((t) => `${t.slice(0, t.lastIndexOf('/'))}/*${t.slice(t.lastIndexOf('.'))}`)),
    ],
    ...(deps ? { deps } : {}),
    provider,
    runtime,
    ...(traces ? { traces } : {}),
    todo,
    mcp,
    ...(found.model ? { model: found.model } : {}),
    inCode,
  };
}

export async function initCommand(
  repo: Repo,
  ctx: Ctx,
  opts: { force?: boolean; name?: string },
): Promise<void> {
  const cfgPath = repo.path('.verctrl', 'config.yaml');
  if (existsSync(cfgPath) && !opts.force) {
    ctx.log(`.verctrl/config.yaml already exists. Creating a snapshot from it (use --force to re-detect).`);
  } else {
    const d = await detect(repo);
    const pkg = await readFile(repo.path('package.json'), 'utf8')
      .then((t) => JSON.parse(t) as { name?: string })
      .catch(() => ({ name: undefined }));
    const agent = opts.name ?? pkg.name?.replace(/^@[^/]+\//, '') ?? repo.root.split('/').pop() ?? 'agent';
    const config = {
      version: 1,
      agent,
      runtime:
        d.runtime === 'http'
          ? {
              kind: 'http',
              start: 'npm run agent:serve -- --port $PORT',
              turn_url: 'http://127.0.0.1:$PORT/turn',
              health_url: 'http://127.0.0.1:$PORT/healthz',
              tools: 'returned',
            }
          : { kind: d.runtime },
      components: {
        model: d.model
          ? { provider: d.provider, name: d.model.name, params: {} }
          : { provider: d.provider, name_env: 'AGENT_MODEL', params: {} },
        prompt: d.prompt,
        tools: d.tools,
        knowledge: d.knowledge,
        context: d.context,
        config: {},
        ...(d.deps ? { deps: d.deps } : {}),
      },
      ...(d.traces ? { traces: d.traces } : {}),
      world: { twins: {}, sandbox: {}, generated_fallback: true },
      eval: { episodes: 200, noise: 'full', gate: 'no-regressions', budget_usd: 5 },
      scenarios: { commit: false },
    };
    const header = [
      '# verCtrl manifest (human-edited). Docs: https://verctrl.com/docs/cli',
      ...d.todo.map((t) => `# TODO ${t}`),
      '',
    ].join('\n');
    await writeFileEnsured(cfgPath, `${header}${stringify(config, { lineWidth: 0 })}`);
    if (!existsSync(repo.path('.verctrl', 'rules.yaml'))) {
      await writeFileEnsured(
        repo.path('.verctrl', 'rules.yaml'),
        '# Add rules with: verctrl rules add "Never promise a delivery date"\nversion: 1\nrules: []\n',
      );
    }
    await writeFileEnsured(
      repo.path('.verctrl', 'twins', 'README.md'),
      'Hand-written twins: one file per tool, `<tool>.ts`, exporting `default { name, seed(scenario), call(args, state, ctx) }`.\nThey run with no network and no filesystem. See https://verctrl.com/docs/twins\n',
    );
    const gi = repo.path('.gitignore');
    const existing = existsSync(gi) ? await readFile(gi, 'utf8') : '';
    const missing = GITIGNORE.filter((l) => !existing.split('\n').includes(l));
    if (missing.length)
      await appendFile(
        gi,
        `${existing && !existing.endsWith('\n') ? '\n' : ''}# verCtrl local state\n${missing.join('\n')}\n`,
      );
    ctx.log(`${ctx.c.bold('Wrote .verctrl/config.yaml')} for agent "${agent}"`);
    ctx.log(
      `  runtime ${d.runtime}, model ${d.provider}/${d.model ? `${d.model.name} (from ${d.model.file}:${d.model.line})` : 'name from $AGENT_MODEL'}`,
    );
    ctx.log(
      `  prompt ${d.prompt.length ? `${d.prompt.join(', ')}${d.inCode.prompt ? ' (read from your code)' : ''}` : ctx.c.worse('not found')}`,
    );
    ctx.log(
      `  tools ${d.tools.length ? `${d.tools.join(', ')}${d.inCode.tools ? ' (read from your code)' : ''}` : ctx.c.worse('not found')}`,
    );
    if (d.knowledge.length) ctx.log(`  knowledge ${d.knowledge.map((k) => k.path).join(', ')}`);
    if (d.context.length) ctx.log(`  context ${d.context.join(', ')}`);
    if (d.deps) ctx.log(`  deps ${d.deps}`);
    for (const t of d.todo) ctx.log(ctx.c.worse(`  TODO ${t}`));
  }
  await loadRules(repo);
  await commitSnapshot(repo, ctx, { message: 'verctrl init', gitCommit: false });
}
