import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { modelsInSource, providerFor } from '../src/models.js';
import { cli, copyToTemp, EXAMPLES, gitInit, sh } from './helpers.js';

// Projects written the way people write them, and what went wrong on each with 0.1.5 (docs/DECISIONS.md D117).
const noKeys = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '', GOOGLE_API_KEY: '' };
const ok = (r: ReturnType<typeof cli>) => expect(r.code, r.stderr + r.stdout).toBe(0);

function project(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'verctrl-real-')));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  gitInit(dir);
  return dir;
}
const edit = (dir: string, p: string, from: string, to: string) => {
  const text = readFileSync(join(dir, p), 'utf8');
  expect(text).toContain(from);
  writeFileSync(join(dir, p), text.replaceAll(from, to));
};
const config = (dir: string) => readFileSync(join(dir, '.verctrl', 'config.yaml'), 'utf8');
const lock = (dir: string) => readFileSync(join(dir, 'agent.lock'), 'utf8');

const AGENT = `import Anthropic from '@anthropic-ai/sdk';
const SYSTEM_PROMPT = 'You help customers of a small shop with orders and returns. Be brief.';
export const run = (messages) =>
  new Anthropic().messages.create({ model: 'claude-sonnet-5-5', system: SYSTEM_PROMPT, messages });
`;
const ANTHROPIC = '{"name":"bot","dependencies":{"@anthropic-ai/sdk":"^1.0.0"}}';

describe('finding the models an app uses', () => {
  const names = (text: string, path = 'a.ts') =>
    modelsInSource(text, path).map((m) => `${m.provider}/${m.name}${m.env ? ` $${m.env}` : ''}`);

  it('reads the usual ways to name one', () => {
    expect(
      names("import x from 'openai';\nconst r = { model: process.env.CHAT_MODEL ?? 'gpt-4o' };"),
    ).toEqual(['openai/gpt-4o $CHAT_MODEL']);
    expect(
      names('from google import genai\nMODEL = os.getenv("GEMINI_MODEL", "gemini-3.8-flash")', 'a.py'),
    ).toEqual(['google/gemini-3.8-flash $GEMINI_MODEL']);
    expect(names("import { groq } from '@ai-sdk/groq';\nconst m = groq('llama-3.3-70b');")).toEqual([
      'openai-compatible/llama-3.3-70b',
    ]);
    expect(names("import x from 'openai';\nconst r = { role: a ? 'model' : 'user' };")).toEqual([]);
    expect(names("import x from 'openai';\nx({ model: 'my-tuned-model' })")).toEqual([
      'openai-compatible/my-tuned-model',
    ]);
  });

  it('is not fooled by comments, tools, embeddings or other words', () => {
    expect(names("// model: 'gpt-4o'\n/* 'claude-sonnet-5' */ const a = 'claude-code';")).toEqual([]);
    expect(names("embed({ model: 'gemini-embedding-001' }); const car = { model: 'Corolla' };")).toEqual([]);
    expect(names('# "gpt-4o"\nx = "http://a.b/#c"', 'a.py')).toEqual([]);
  });

  it("a name of another company's model moves to its provider, unless the endpoint is the app's own", () => {
    expect(providerFor('gemini-3.8-flash', 'anthropic')).toBe('google');
    expect(providerFor('gemini-3.8-flash', 'openai-compatible')).toBe('openai-compatible');
    expect(providerFor('model-b', 'fixture')).toBe('fixture');
  });
});

describe('a model switched in the code is a change', () => {
  it('sees it in status, commit and log, and rollback takes it back', () => {
    const dir = project({ 'package.json': ANTHROPIC, 'src/agent.ts': AGENT });
    ok(cli(dir, ['init']));
    expect(config(dir)).toMatch(/from: src\/agent\.ts/);
    expect(config(dir)).not.toMatch(/name: claude/);
    ok(cli(dir, ['commit', '-m', 'first']));

    edit(dir, 'src/agent.ts', 'claude-sonnet-5-5', 'claude-haiku-5-5');
    const status = cli(dir, ['status']).stdout;
    expect(status).toContain('model name: "claude-sonnet-5-5" → "claude-haiku-5-5"');
    expect(status).not.toContain('nothing changed');
    ok(cli(dir, ['commit', '-m', 'cheaper model\n\nCo-Authored-By: Some Assistant <a@example.com>']));
    edit(dir, 'src/agent.ts', 'Be brief.', 'Be brief and kind.');
    ok(cli(dir, ['commit', '-m', 'kinder']));

    const log = cli(dir, ['--json', 'versions']).json as { versions: Record<string, unknown>[] };
    expect(log.versions.map((v) => [v.model, v.message])).toEqual([
      ['anthropic/claude-haiku-5-5', 'kinder'],
      ['anthropic/claude-haiku-5-5', 'cheaper model'],
      ['anthropic/claude-sonnet-5-5', 'first'],
    ]);
    expect(log.versions[1]).toMatchObject({ author: 'test', with: ['Some Assistant'], model_changed: true });
    const models = cli(dir, ['--json', 'versions', '--models']).json as { versions: { message: string }[] };
    expect(models.versions.map((v) => v.message)).toEqual(['cheaper model', 'first']);
    expect(JSON.stringify(log)).not.toContain('a@example.com');

    ok(cli(dir, ['rollback']));
    ok(cli(dir, ['rollback']));
    expect(readFileSync(join(dir, 'src/agent.ts'), 'utf8')).toBe(AGENT);
  });

  it('follows a switch to another company', () => {
    const dir = project({ 'package.json': ANTHROPIC, 'src/agent.ts': AGENT });
    ok(cli(dir, ['init']));
    edit(dir, 'src/agent.ts', 'claude-sonnet-5-5', 'gemini-3.8-flash');
    const s = cli(dir, ['status']).stdout;
    expect(s).toContain('model provider: "anthropic" → "google"');
  });

  it('warns when an older config pins a model the code no longer uses', () => {
    const dir = project({ 'package.json': ANTHROPIC, 'src/agent.ts': AGENT });
    ok(cli(dir, ['init']));
    edit(dir, '.verctrl/config.yaml', 'from: src/agent.ts', 'name: claude-sonnet-5-5');
    expect(cli(dir, ['status']).stdout).not.toContain('pins the model');
    edit(dir, 'src/agent.ts', 'claude-sonnet-5-5', 'claude-haiku-5-5');
    expect(cli(dir, ['status']).stdout).toMatch(
      /pins the model to claude-sonnet-5-5, but your code uses claude-haiku-5-5/,
    );
  });

  it('going back to a version from before the code was tracked never deletes code', () => {
    const dir = project({
      'package.json': ANTHROPIC,
      'src/agent.ts': AGENT,
      'prompts/system.md': 'You help customers.\n',
    });
    ok(cli(dir, ['init']));
    const full = config(dir);
    writeFileSync(
      join(dir, '.verctrl/config.yaml'),
      full.replace(/ {2}code:\n( {4}- .*\n)+/, '').replace('from: src/agent.ts', 'name: claude-sonnet-5-5'),
    );
    ok(cli(dir, ['commit']));
    writeFileSync(join(dir, '.verctrl/config.yaml'), full);
    ok(cli(dir, ['commit']));
    ok(cli(dir, ['rollback', '--force']));
    expect(existsSync(join(dir, 'src/agent.ts'))).toBe(true);
  });
});

describe('setting up a real project', () => {
  it('Vercel AI SDK: two companies, an inline prompt, tools made by calls', () => {
    const dir = project({
      'package.json':
        '{"name":"chat","dependencies":{"ai":"^6","@ai-sdk/google":"^3","@ai-sdk/anthropic":"^3"}}',
      'lib/title.ts':
        "import { generateText } from 'ai';\nimport { anthropic } from '@ai-sdk/anthropic';\nexport const title = (q) => generateText({ model: anthropic('claude-haiku-5-5'), prompt: q });\n",
      'app/api/chat/route.ts':
        "import { streamText, tool } from 'ai';\nimport { google } from '@ai-sdk/google';\nimport { z } from 'zod';\nexport async function POST(req) {\n  return streamText({\n    model: google('gemini-3.8-flash'),\n    system: 'You are the travel desk. Never promise a refund before it is approved.',\n    tools: { flights: tool({ description: 'Find flights', inputSchema: z.object({}) }) },\n  });\n}\n",
    });
    const r = cli(dir, ['init']);
    ok(r);
    expect(r.stdout).toContain('google/gemini-3.8-flash');
    expect(r.stdout).toContain('prompt app/api/chat/route.ts#system');
    expect(r.stdout).toMatch(/made by function calls/);
    expect(lock(dir)).toContain('claude-haiku-5-5');
    // The other model counts too.
    ok(cli(dir, ['commit', '-m', 'one']));
    edit(dir, 'lib/title.ts', 'claude-haiku-5-5', 'claude-sonnet-5-5');
    expect(cli(dir, ['status']).stdout).toContain(
      'models in lib/title.ts: claude-haiku-5-5 → claude-sonnet-5-5',
    );
  });

  it('Python with Gemini: the environment, its default, and .env', () => {
    const dir = project({
      'requirements.txt': 'google-genai\n',
      '.gitignore': '.env\n',
      'bot.py':
        'import os\nfrom google import genai\nMODEL = os.getenv("GEMINI_MODEL", "gemini-3.8-flash")\nSYSTEM_PROMPT = """You answer questions about a gym. Never give medical advice."""\n',
    });
    ok(cli(dir, ['init']));
    expect(lock(dir)).toMatch(/name: gemini-3\.8-flash/);
    expect(lock(dir)).toMatch(/provider: google/);
    writeFileSync(join(dir, '.env'), 'GEMINI_MODEL=gemini-3.5-flash-lite\nGEMINI_API_KEY=not-a-key-1234\n');
    expect(cli(dir, ['status']).stdout).toContain('"gemini-3.8-flash" → "gemini-3.5-flash-lite"');
    expect(cli(dir, ['status'], { GEMINI_MODEL: 'gemini-4-neon' }).stdout).toContain('"gemini-4-neon"');
    ok(cli(dir, ['commit', '-m', 'lite']));
    expect(sh(dir, 'show', '--format=', 'HEAD')).not.toContain('not-a-key');
  });

  it('one app of a larger repository is set up in its own folder', () => {
    const dir = project({
      'package.json': '{"name":"all","workspaces":["apps/*"]}',
      'apps/bot/package.json': ANTHROPIC,
      'apps/bot/src/agent.ts': AGENT,
      'apps/other/x.ts': AGENT.replace('claude-sonnet-5-5', 'gpt-4o'),
    });
    const bot = join(dir, 'apps/bot');
    ok(cli(bot, ['init']));
    expect(lock(bot)).toContain('claude-sonnet-5-5');
    expect(existsSync(join(dir, 'agent.lock'))).toBe(false);
    ok(cli(bot, ['commit', '-m', 'one']));
    edit(bot, 'src/agent.ts', 'claude-sonnet-5-5', 'claude-haiku-5-5');
    expect(cli(join(bot, 'src'), ['status']).stdout).toContain('claude-haiku-5-5');
    ok(cli(bot, ['commit', '-m', 'two']));
    expect((cli(bot, ['--json', 'versions']).json as { versions: unknown[] }).versions).toHaveLength(2);
    ok(cli(bot, ['ci', 'github']));
    expect(readFileSync(join(dir, '.github/workflows/verctrl-apps-bot.yml'), 'utf8')).toContain(
      'world: "apps/bot"',
    );
    ok(cli(bot, ['commit', '-m', 'check']));
    expect(sh(dir, 'status', '--porcelain', '-uall', '--', '.github', 'apps/bot')).toBe('');
  });

  it('samples, tests and price lists are not the app', () => {
    const dir = project({
      'package.json': ANTHROPIC,
      'src/agent.ts': AGENT,
      'examples/demo.ts': AGENT.replace('claude-sonnet-5-5', 'gpt-4o'),
      'src/agent.test.ts': AGENT.replace('claude-sonnet-5-5', 'gpt-4.1'),
      'src/prices.ts': `export const P = [${[1, 2, 3, 4, 5, 6, 7].map((n) => `'gpt-${n}'`).join(', ')}];`,
    });
    ok(cli(dir, ['init']));
    expect(lock(dir)).toContain('claude-sonnet-5-5');
    expect(lock(dir)).not.toMatch(/gpt-/);
  });
});

describe('rehearsing models', () => {
  const env = { AGENT_MODEL: 'model-a' };
  let built = '';
  beforeAll(() => {
    built = copyToTemp(
      join(EXAMPLES, 'shop-assistant'),
      (p) => !/\.verctrl\/(runs|cache|blobs)|\/traces$/.test(p),
    );
    // The chats are generated, not in git.
    const made = spawnSync(process.execPath, ['scripts/generate-traces.mjs', '--count', '400'], {
      cwd: built,
    });
    expect(made.status).toBe(0);
    ok(cli(built, ['traces', 'import', 'traces'], env));
    ok(cli(built, ['world', 'build'], env));
  }, 60000);
  const demo = (byEnv: boolean) => {
    const dir = copyToTemp(built);
    if (byEnv) edit(dir, '.verctrl/config.yaml', 'name: model-a', 'name_env: AGENT_MODEL');
    gitInit(dir);
    ok(cli(dir, ['commit', '-m', 'base'], env));
    return dir;
  };

  it('a model switched in the environment is compared with the one agent.lock recorded', () => {
    const dir = demo(true);
    const r = cli(dir, ['--json', 'eval', '--episodes', '40'], { AGENT_MODEL: 'model-b' });
    expect(r.json).toMatchObject({
      baseline: { model: 'fixture/model-a' },
      candidate: { model: 'fixture/model-b' },
    });
    // CI has no AGENT_MODEL, or an old one: the committed lock says it.
    ok(cli(dir, ['commit', '-m', 'model b'], { AGENT_MODEL: 'model-b' }));
    const ci = cli(dir, ['--json', 'eval', '--ci', '--baseline', 'HEAD~1', '--episodes', '40'], env);
    expect(ci.json, ci.stderr).toMatchObject({
      baseline: { model: 'fixture/model-a' },
      candidate: { model: 'fixture/model-b' },
    });
  }, 60000);

  it('compare tries other models without touching the code, and one that cannot run does not stop it', () => {
    const dir = demo(false);
    const before = sh(dir, 'status', '--porcelain');
    const r = cli(dir, ['--json', 'compare', 'fixture/model-b', 'openai/gpt-4o', '--episodes', '40'], noKeys);
    ok(r);
    const out = r.json as { baseline: string; models: { model: string; error?: string; tested?: number }[] };
    expect(out.baseline).toBe('fixture/model-a');
    expect(out.models[0]).toMatchObject({ model: 'fixture/model-b', tested: 40 });
    expect(out.models[1]?.error).toMatch(/OPENAI_API_KEY/);
    expect(sh(dir, 'status', '--porcelain')).toBe(before);
    expect(cli(dir, ['compare', 'fixture/model-b', '--episodes', '40']).stdout).toMatch(/price in\/out/);
    const same = cli(dir, ['eval', '--model', 'fixture/model-a']);
    expect(same.code).toBe(2);
    expect(same.stderr).toMatch(/already uses/);
  }, 90000);

  it('keeps a failure by the id the report shows, and made-up situations survive a rebuild', () => {
    const dir = demo(false);
    cpSync(join(dir, 'variants/after/prompts'), join(dir, 'prompts'), { recursive: true });
    const worse = cli(dir, [
      '--json',
      'eval',
      '--model',
      'fixture/model-b',
      '--baseline',
      'HEAD',
      '--episodes',
      '60',
    ]).json as {
      episodes: { scenario_id: string; classification: string }[];
    };
    const id = worse.episodes[0]?.scenario_id as string;
    expect(id).toMatch(/^s-/);
    const count = () =>
      readFileSync(join(dir, '.verctrl/scenarios/scenarios.jsonl'), 'utf8').trim().split('\n').length;
    const n = count();
    ok(cli(dir, ['incident', 'add', id]));
    // A teammate has the situations, not the recorded chats they were built from.
    spawnSync('rm', [join(dir, '.verctrl/scenarios/traces.jsonl')]);
    ok(cli(dir, ['world', 'build']));
    expect(count()).toBe(n + 1);
    expect(cli(dir, ['incident', 'add', 's-nothing']).stderr).toMatch(/show --worse/);
  }, 90000);

  it('a dry run needs no key', () => {
    const dir = demo(false);
    const r = cli(dir, ['compare', 'claude-sonnet-5-5', 'gpt-4o', '--dry-run'], { ...noKeys, HOME: dir });
    ok(r);
    expect(r.stdout.match(/estimated cost: \$/g), r.stdout).toHaveLength(2);
  }, 60000);
});

describe('the merge check works in a fresh clone', () => {
  it('ci shares the situations and nothing that was masked', () => {
    const dir = project({ 'package.json': ANTHROPIC, 'src/agent.ts': AGENT });
    ok(cli(dir, ['init']));
    ok(cli(dir, ['rules', 'add', 'Never promise a delivery date']));
    writeFileSync(
      join(dir, 'chats.csv'),
      'conversation_id,role,content\n1,user,Where is my order? I am ann@example.com\n1,assistant,On its way\n',
    );
    ok(cli(dir, ['traces', 'import', 'chats.csv']));
    ok(cli(dir, ['world', 'build']));
    ok(cli(dir, ['commit', '-m', 'set up']));
    const clone = () => {
      const to = realpathSync(mkdtempSync(join(tmpdir(), 'verctrl-clone-')));
      sh(to, 'clone', '-q', dir, 'c');
      return join(to, 'c');
    };
    const without = cli(clone(), ['eval', '--ci'], noKeys);
    expect(without.code).toBe(2);
    expect(without.stderr).toMatch(/not in this copy of the project[\s\S]*verctrl ci github/);

    const r = cli(dir, ['ci', 'github']);
    ok(r);
    expect(r.stdout).toContain('ANTHROPIC_API_KEY');
    const yml = readFileSync(join(dir, '.github/workflows/verctrl.yml'), 'utf8');
    expect(yml).toContain('ANTHROPIC_API_KEY: $'.concat('{{ secrets.ANTHROPIC_API_KEY }}'));
    ok(cli(dir, ['ci', 'github']));
    // Plain git sees the situations, and only them.
    expect(sh(dir, 'status', '--porcelain', '-uall')).toContain('.verctrl/scenarios/scenarios.jsonl');
    expect(sh(dir, 'status', '--porcelain', '-uall')).not.toMatch(/tokens|traces|id-salt/);
    ok(cli(dir, ['commit', '-m', 'check']));
    expect(sh(dir, 'ls-files', '.verctrl/scenarios')).toBe('.verctrl/scenarios/scenarios.jsonl');
    // The check and the .gitignore lines went in with it.
    expect(sh(dir, 'status', '--porcelain', '-uall')).toBe('?? chats.csv');
    ok(cli(dir, ['init', '--force']));
    expect(config(dir)).toMatch(/commit: true/);
    expect(sh(dir, 'status', '--porcelain', '--', '.gitignore')).toBe('');
    // Somebody's own edit of .gitignore stays theirs.
    writeFileSync(join(dir, '.gitignore'), `${readFileSync(join(dir, '.gitignore'), 'utf8')}secret-plans/\n`);
    edit(dir, 'src/agent.ts', 'Be brief.', 'Be kind.');
    ok(cli(dir, ['commit', '-m', 'kinder']));
    expect(sh(dir, 'status', '--porcelain', '-uno')).toBe('M .gitignore');
    expect(sh(dir, 'show', 'HEAD:.verctrl/scenarios/scenarios.jsonl')).not.toContain('ann@example.com');
    ok(cli(clone(), ['eval', '--ci', '--dry-run', '--baseline', 'HEAD'], noKeys));
  }, 60000);

  it('starts the old version of a server that needs installed packages and .env', () => {
    const dir = project({
      'package.json': '{"name":"srv","type":"module","scripts":{"agent:serve":"node server.mjs"}}',
      '.gitignore': 'node_modules\n.env\n',
      'prompts/system.md': 'Answer briefly.\n',
      'server.mjs': `import { createServer } from 'node:http';
import { reply } from 'my-package';
if (!process.env.SHOP_NAME && !process.loadEnvFile) throw new Error('no SHOP_NAME');
try { process.loadEnvFile(); } catch {}
if (!process.env.SHOP_NAME) throw new Error('no SHOP_NAME');
const model = process.env.AGENT_MODEL ?? 'claude-sonnet-5-5';
createServer((q, s) => {
  s.setHeader('content-type', 'application/json');
  s.end(JSON.stringify(process.env.WRONG ? { reply: reply(model) } : { messages: [{ role: 'assistant', content: reply(model) }] }));
}).listen(process.env.PORT);
`,
    });
    mkdirSync(join(dir, 'node_modules/my-package'), { recursive: true });
    writeFileSync(
      join(dir, 'node_modules/my-package/package.json'),
      '{"name":"my-package","type":"module","main":"i.js"}',
    );
    writeFileSync(
      join(dir, 'node_modules/my-package/i.js'),
      "export const reply = (m) => (m.includes('haiku') ? 'It arrives tomorrow, guaranteed.' : 'I will check.');",
    );
    writeFileSync(join(dir, '.env'), 'SHOP_NAME=Ann\n');
    ok(cli(dir, ['init']));
    edit(dir, '.verctrl/config.yaml', 'npm run agent:serve -- --port $PORT', 'node server.mjs');
    ok(cli(dir, ['rules', 'add', 'Never promise a delivery date']));
    writeFileSync(
      join(dir, 'chats.csv'),
      'conversation_id,role,content\n1,user,Where is my order?\n1,assistant,Soon\n',
    );
    ok(cli(dir, ['traces', 'import', 'chats.csv']));
    ok(cli(dir, ['world', 'build']));
    ok(cli(dir, ['commit', '-m', 'one']));
    const r = cli(dir, ['--json', 'eval'], noKeys);
    expect(r.json, r.stderr).toMatchObject({ counts: { total: 1, errors: 0, same: 1 } });
    const swap = cli(dir, ['--json', 'eval', '--model', 'claude-haiku-5-5'], noKeys);
    expect(swap.json, swap.stderr).toMatchObject({
      counts: { worse: 1 },
      baseline: { model: 'anthropic/claude-sonnet-5-5' },
    });
    const wrong = cli(dir, ['eval'], { ...noKeys, WRONG: '1' });
    expect(wrong.code).toBe(3);
    expect(wrong.stderr).toMatch(/answer has no messages/);
    // What the clean checkout borrowed is still here.
    expect(existsSync(join(dir, 'node_modules/my-package/i.js'))).toBe(true);
    expect(sh(dir, 'worktree', 'list').split('\n')).toHaveLength(1);
  }, 60000);
});
