import { existsSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { stringify } from 'yaml';
import type { Ctx } from '../context.js';
import { type FoundModel, modelEnvInSource, sdkProvider } from '../models.js';
import { CLI } from '../name.js';
import { loadConfig, loadRules, type Repo, writeFileEnsured } from '../repo.js';
import { appCode, type CodeFile, isAppFile, isSideFile, modelFiles, usesAi } from '../scan.js';
import { parseToolFile, workingTree } from '../snapshot.js';
import { findInSource } from '../source-values.js';
import { startHistory } from './history.js';
import { commitSnapshot } from './snapshot.js';

const SHARED_LINE = '!.verctrl/scenarios/scenarios.jsonl';
export const GITIGNORE = [
  '.verctrl/scenarios/',
  '.verctrl/blobs/',
  '.verctrl/cache/',
  '.verctrl/runs/',
  '.verctrl/history/',
];

interface Detected {
  prompt: string[];
  tools: string[];
  knowledge: { path: string }[];
  context: string[];
  deps?: string;
  /** False when nothing in the project shows a prompt, a tool or a call to a model. */
  ai: boolean;
  provider: 'anthropic' | 'openai' | 'google' | 'openai-compatible';
  /** The provider is a placeholder: nothing in the project says which one it is. */
  providerUnknown: boolean;
  runtime: 'anthropic-tools' | 'openai-chat' | 'http';
  traces?: { format: 'otel' | 'langfuse' | 'langsmith' | 'chat'; path: string };
  todo: string[];
  mcp: string[];
  /** The app's main model, when the code names one. */
  model?: FoundModel & { file: string; nth: number };
  /** An environment variable the code reads its model from, with no default. */
  modelEnv?: string;
  /** Every source file that decides which model is used. */
  code: string[];
  /** Where in the code the prompt and tools were found (for the log). */
  inCode: { prompt: boolean; tools: boolean };
}

/** Detects prompts, tool schemas, model config, knowledge, policies and dependency lockfiles (SPEC section 8). */
export async function detect(repo: Repo): Promise<Detected> {
  const src = workingTree(repo);
  const todo: string[] = [];
  const all = await src.list('**/*');
  // Examples, samples and scripts are not the app, unless there is nothing else.
  let code: CodeFile[] = await appCode(src, all);
  const side = !modelFiles(code).length;
  if (side) code = [...code, ...(await appCode(src, all, true))];
  const visible = all.filter((f) => isAppFile(f) && (side || !isSideFile(f)));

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

  let provider = 'anthropic' as Detected['provider'];
  let runtime: Detected['runtime'] = 'anthropic-tools';
  const manifests = `${(await src.read('package.json')) ?? ''}\n${(await src.read('requirements.txt')) ?? ''}\n${(await src.read('pyproject.toml')) ?? ''}`;
  const hasAnthropic = /@anthropic-ai\/sdk|["'\s]anthropic["'\s=>]/.test(manifests);
  const hasOpenai = /["'\s]openai["'\s=>@]/.test(manifests);
  const hasServer = /"(express|fastify|hono|koa)"|"agent:serve"|flask|fastapi|uvicorn/.test(manifests);
  const hasGoogle = /@google\/gen|google-genai|google-generativeai|@ai-sdk\/google/.test(manifests);
  if (!hasAnthropic && hasOpenai) provider = 'openai';
  else if (!hasAnthropic && hasGoogle) provider = 'google';
  const named = hasAnthropic || hasOpenai || hasGoogle;
  const sdk = code.map((f) => sdkProvider(f.text)).find((x) => x) as Detected['provider'] | undefined;
  if (sdk && !named) provider = sdk;
  let providerUnknown = !sdk && !named;
  // Most agents keep the prompt and the tool list in code: read them where they are (path#name).
  // A prompt in a file that talks to a model comes before one that only looks like a prompt.
  const talking = code.filter((f) => f.ai || f.models.length);
  const found = findInSource(talking.length ? talking : code);
  if (!found.prompts.length && talking.length) found.prompts = findInSource(code).prompts;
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

  const promptFile = prompt[0]?.includes('#') ? prompt[0].split('#')[0] : undefined;
  const files = modelFiles(code, promptFile);
  const first = files.find((f) => f.models.length);
  let model: Detected['model'];
  let modelEnv: string | undefined;
  if (first) {
    // The model called closest to the prompt is the one that answers with it.
    const at = promptFile === first.path ? promptPosition(first.text, prompt[0] as string) : 0;
    const ranked = first.models.map((m, i) => ({ m, i, d: Math.abs(m.at - at) }));
    const best = (at ? [...ranked].sort((a, b) => a.d - b.d) : ranked)[0] as (typeof ranked)[number];
    model = { ...best.m, file: first.path, nth: best.i + 1 };
    provider = best.m.provider as Detected['provider'];
    providerUnknown = false;
  } else
    for (const f of files) {
      modelEnv ??= modelEnvInSource(f.text, f.path) ?? undefined;
    }
  if (provider !== 'anthropic') runtime = 'openai-chat';
  if (existsSync(repo.path('pnpm-workspace.yaml')) || /"workspaces"\s*:/.test(manifests))
    todo.unshift(
      `this is the top of a repository with several packages: if your AI app is one of them, delete this .verctrl folder and run ${CLI} init inside its folder`,
    );
  const names = [...new Set(files.flatMap((f) => f.models.map((m) => m.name)))];
  if (model && names.length > 1)
    todo.push(
      `components.model: your code names ${names.length} models (${names.join(', ')}). All are tracked; ${model.name} is rehearsed as the main one. Change components.model.from if another one answers your users`,
    );
  if (provider === 'openai-compatible' && !model?.base_url)
    todo.push(
      `components.model.base_url: the address of the service that runs ${model?.name ?? 'your model'}`,
    );

  // Tools written as function calls (tool({…}), @tool) only exist when the app runs.
  const liveTools =
    !tools.length &&
    code.some(
      (f) =>
        f.ai &&
        /\btool\(\s*[{(]|@(?:\w+\.)?(?:function_)?tool\b|DynamicStructuredTool|function_declarations|functionDeclarations/.test(
          f.text,
        ),
    );
  const readable = prompt.length > 0 && !!(model || modelEnv) && tools.length > 0;
  if (/"agent:serve"/.test(manifests) || (hasServer && !readable)) {
    runtime = 'http';
    todo.push(
      'runtime.start and runtime.turn_url: the command that starts your agent server and its turn endpoint (see docs/CLI.md, http runtime)',
    );
  }
  const more = found.filled.length > 4 ? ` and ${found.filled.length - 4} more` : '';
  if (!prompt.length && found.filled.length)
    todo.push(
      `components.prompt: your prompts have values filled in while the app runs (${found.filled.slice(0, 4).join(', ')}${more}), so verCtrl cannot read them as they are sent. Put the part that never changes in a file or a constant and list it here, or use the http runtime, which runs your own code (see https://verctrl.com/docs/cli)`,
    );
  else if (!prompt.length)
    todo.push(
      'components.prompt: the system prompt, as a file (prompts/system.md) or a constant in your code (src/agent.ts#SYSTEM_PROMPT)',
    );
  if (liveTools)
    todo.push(
      'components.tools: your tools are made by function calls in your code, which verCtrl cannot read without running it. Write their definitions as JSON files (tools/*.json), or use the http runtime, which runs your own code (see docs/CLI.md)',
    );
  else if (!tools.length)
    todo.push(
      'components.tools: your tool definitions, as JSON files or a constant in your code (src/agent.ts#tools), if it uses any',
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

  if (providerUnknown && !modelEnv)
    todo.push(
      'components.model: no model was found in your code. Set provider and name here, or name_env if the name comes from an environment variable',
    );
  const ai =
    prompt.length + tools.length + mcp.length + found.filled.length > 0 ||
    named ||
    /"agent:serve"/.test(manifests) ||
    (await usesAi(src, all, code));

  return {
    ai,
    providerUnknown,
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
    ...(model ? { model } : {}),
    ...(modelEnv ? { modelEnv } : {}),
    code: files.map((f) => f.path).slice(0, 40),
    inCode,
  };
}

/** Where a prompt found in code is written, so the model call next to it can be told from the others. */
function promptPosition(text: string, ref: string): number {
  const name = ref.slice(ref.lastIndexOf('#') + 1);
  // The place it is used says more than the place it is defined, so the last mention counts.
  return Math.max(0, text.lastIndexOf(name));
}

/** How the config names the main model: where the code says it, so that a switch in the code is seen. */
function modelConfig(d: Detected) {
  if (!d.model) return { provider: d.provider, name_env: d.modelEnv ?? 'AGENT_MODEL', params: {} };
  return {
    provider: d.provider,
    from: d.model.file,
    ...(d.model.nth > 1 ? { nth: d.model.nth } : {}),
    ...(d.model.base_url ? { base_url: d.model.base_url } : {}),
    params: {},
  };
}

export async function initCommand(
  repo: Repo,
  ctx: Ctx,
  opts: { force?: boolean; name?: string; history?: boolean; connect?: boolean },
): Promise<void> {
  const history =
    opts.history === false
      ? null
      : await startHistory(repo, ctx, opts.connect === false ? { connect: false } : {});
  const cfgPath = repo.path('.verctrl', 'config.yaml');
  if (existsSync(cfgPath) && !opts.force) {
    // Version 0.1.7 set up this file in projects that have no AI inside, with a model name nobody can give.
    const cfg = await loadConfig(repo);
    if (
      cfg.components.model.name_env === 'AGENT_MODEL' &&
      !process.env.AGENT_MODEL &&
      !(await detect(repo)).ai
    ) {
      ctx.log('');
      ctx.log(`see it: ${CLI} log   find a change: ${CLI} find <words>`);
      ctx.log(
        ctx.c.dim(
          `No AI inside this app was found, so .verctrl/config.yaml and agent.lock from an earlier init are not used. You can delete both. If there is AI inside: ${CLI} init --force`,
        ),
      );
      ctx.result({ history, agent: null });
      return;
    }
    ctx.log(`.verctrl/config.yaml already exists. Creating a snapshot from it (use --force to re-detect).`);
  } else {
    const d = await detect(repo);
    if (!d.ai && !opts.force) {
      ctx.log('');
      ctx.log(`see it: ${CLI} log   find a change: ${CLI} find <words>`);
      ctx.log(
        ctx.c.dim(
          `No AI inside this app was found, so there is no prompt or model of its own to track. If there is: ${CLI} init --force`,
        ),
      );
      ctx.result({ history, agent: null });
      return;
    }
    ctx.log('');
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
        model: modelConfig(d),
        prompt: d.prompt,
        tools: d.tools,
        knowledge: d.knowledge,
        context: d.context,
        config: {},
        ...(d.deps ? { deps: d.deps } : {}),
        ...(d.code.length ? { code: d.code } : {}),
      },
      ...(d.traces ? { traces: d.traces } : {}),
      world: { twins: {}, sandbox: {}, generated_fallback: true },
      eval: { episodes: 200, noise: 'full', gate: 'no-regressions', budget_usd: 5 },
      scenarios: {
        commit:
          existsSync(repo.path('.gitignore')) &&
          (await readFile(repo.path('.gitignore'), 'utf8')).includes(SHARED_LINE),
      },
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
    // `verctrl ci` replaced the scenarios line to share scenarios.jsonl.
    const shared = existing.includes(SHARED_LINE);
    const missing = GITIGNORE.filter(
      (l) => !existing.split('\n').includes(l) && !(shared && l === '.verctrl/scenarios/'),
    );
    if (missing.length)
      await appendFile(
        gi,
        `${existing && !existing.endsWith('\n') ? '\n' : ''}# verCtrl local state\n${missing.join('\n')}\n`,
      );
    ctx.log(`${ctx.c.bold('Wrote .verctrl/config.yaml')} for agent "${agent}"`);
    ctx.log(
      `  runtime ${d.runtime}, model ${
        d.model
          ? `${d.provider}/${d.model.name} (from ${d.model.file}:${d.model.line}${d.model.env ? `, or $${d.model.env}` : ''})`
          : d.providerUnknown && !d.modelEnv
            ? ctx.c.worse('not found')
            : `${d.providerUnknown ? '' : `${d.provider}, `}name from $${d.modelEnv ?? 'AGENT_MODEL'}`
      }`,
    );
    if (d.code.length) ctx.log(`  code that chooses a model: ${d.code.join(', ')}`);
    ctx.log(
      `  prompt ${d.prompt.length ? `${d.prompt.join(', ')}${d.inCode.prompt ? ' (read from your code)' : ''}` : ctx.c.worse('not found')}`,
    );
    ctx.log(
      `  tools ${d.tools.length ? `${d.tools.join(', ')}${d.inCode.tools ? ' (read from your code)' : ''}` : 'none found'}`,
    );
    if (d.knowledge.length) ctx.log(`  knowledge ${d.knowledge.map((k) => k.path).join(', ')}`);
    if (d.context.length) ctx.log(`  context ${d.context.join(', ')}`);
    if (d.deps) ctx.log(`  deps ${d.deps}`);
    for (const t of d.todo) ctx.log(ctx.c.worse(`  TODO ${t}`));
  }
  await loadRules(repo);
  await commitSnapshot(repo, ctx, { message: 'verctrl init', gitCommit: false });
}
