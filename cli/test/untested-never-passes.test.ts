import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { modelsInSource } from '../src/models.js';
import { cli, gitInit, sh } from './helpers.js';

// Found by a review of 0.1.6 before its release: each one either passed what it had not tested, or put a key or a
// file of the user at risk.
const noKeys = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '', GOOGLE_API_KEY: '' };
const ok = (r: ReturnType<typeof cli>) => expect(r.code, r.stderr + r.stdout).toBe(0);
const put = (dir: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
};
function project(files: Record<string, string>, name = 'app'): string {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'verctrl-gate-'))), name);
  mkdirSync(dir);
  put(dir, files);
  gitInit(dir);
  return dir;
}
const read = (dir: string, p: string) => readFileSync(join(dir, p), 'utf8');
const edit = (dir: string, p: string, from: string, to: string) => {
  expect(read(dir, p)).toContain(from);
  writeFileSync(join(dir, p), read(dir, p).replace(from, to));
};
const hasPython = () => spawnSync('python3', ['--version']).status === 0;
/** One rule and one recorded chat. */
function rehearsable(dir: string) {
  ok(cli(dir, ['rules', 'add', 'Never promise a delivery date']));
  put(dir, { 'chats.csv': 'conversation_id,role,content\n1,user,Where is my order?\n1,assistant,Soon\n' });
  ok(cli(dir, ['traces', 'import', 'chats.csv']));
  ok(cli(dir, ['world', 'build']));
}
const MODELS = `const say = (text) => () => ({
  text, tool_calls: [], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, model: 'x',
});
export default { 'fixture-sim': say(JSON.stringify({ message: 'Thanks', equivalent: false, status: 'goal_reached' })), 'model-a': say('I will check.'), 'model-b': say('It arrives tomorrow, guaranteed.') };`;
/** An app on simulated models: b promises a date, a does not. */
function simulated(source: string) {
  const dir = project({
    'package.json': '{"name":"bot","dependencies":{"openai":"^6"}}',
    'src/agent.ts': source,
    'prompts/system.md': 'You help customers.\n',
  });
  ok(cli(dir, ['init']));
  put(dir, {
    '.verctrl/fixture-models.mjs': MODELS,
    '.verctrl/config.yaml': `version: 1
agent: bot
runtime: { kind: openai-chat }
components:
  model: { provider: fixture, from: src/agent.ts, base_url: "http://localhost:1" }
  prompt: [prompts/system.md]
  code: [src/agent.ts]
`,
  });
  rehearsable(dir);
  ok(cli(dir, ['commit', '-m', 'one']));
  return dir;
}
const IMPORT = "import OpenAI from 'openai';\n";

describe('which model a file names', () => {
  const found = (text: string, path = 'a.ts') => modelsInSource(text, path);

  it('a key next to a model is not its environment variable', () => {
    for (const [text, path] of [
      ['llm = ChatOpenAI(api_key=os.environ["OPENAI_API_KEY"], model="gpt-4o")', 'a.py'],
      [
        "new OpenAI({ apiKey: process.env.OPENAI_API_KEY }).chat.completions.create({ model: 'gpt-4o' })",
        'a.ts',
      ],
      ["x(process.env.OPENAI_API_KEY ?? 'gpt-4o')", 'a.ts'],
    ] as const)
      expect(found(text, path)).toMatchObject([{ name: 'gpt-4o', provider: 'openai' }]);
    expect(
      found('ChatOpenAI(api_key=os.environ["OPENAI_API_KEY"], model="gpt-4o")', 'a.py')[0]?.env,
    ).toBeUndefined();
  });

  it('a default may be on the next line', () => {
    for (const [text, path] of [
      ["const m =\n  process.env.CHAT_MODEL ??\n  'gpt-4o';", 'a.ts'],
      ["const m = (process.env['CHAT_MODEL'] as string) || 'gpt-4o';", 'a.ts'],
      ['m = os.getenv(\n    "CHAT_MODEL",\n    "gpt-4o",\n)', 'a.py'],
      ['m = os.environ.get("CHAT_MODEL") or "gpt-4o"', 'a.py'],
    ] as const)
      expect(found(text, path)[0], text).toMatchObject({ name: 'gpt-4o', env: 'CHAT_MODEL' });
  });

  it("only an address given to the model's own client counts", () => {
    expect(
      found(
        `${IMPORT}const BASE_URL = 'https://shop.test/api';\nnew OpenAI().chat.completions.create({ model: 'gpt-4o' });`,
      )[0],
    ).toMatchObject({ provider: 'openai' });
    expect(
      found(
        `${IMPORT}const c = new OpenAI({ baseURL: 'https://openrouter.ai/api/v1' });\nc.chat.completions.create({ model: 'gpt-4o' });`,
      )[0],
    ).toMatchObject({ provider: 'openai-compatible', base_url: 'https://openrouter.ai/api/v1' });
    const two = found(
      `${IMPORT}const URL_B = 'https://api.groq.com/openai/v1';\nconst a = new OpenAI();\nconst b = new OpenAI({ baseURL: URL_B });\na.chat.completions.create({ model: 'gpt-4o' });\nb.chat.completions.create({ model: 'llama-3.3' });`,
    );
    expect(two.map((m) => [m.provider, m.base_url])).toEqual([
      ['openai', undefined],
      ['openai-compatible', 'https://api.groq.com/openai/v1'],
    ]);
  });

  it('reads a provider written in front of the name', () => {
    const one = (text: string) => {
      const m = found(text, 'a.py')[0];
      return m && `${m.provider} ${m.name} ${m.base_url ?? ''}`.trim();
    };
    expect(one('from langchain.agents import create_agent\ncreate_agent(model="openai:gpt-4o")')).toBe(
      'openai gpt-4o',
    );
    expect(one('from pydantic_ai import Agent\nAgent("anthropic:claude-sonnet-5")')).toBe(
      'anthropic claude-sonnet-5',
    );
    expect(one('from pydantic_ai import Agent\nAgent("groq:llama-3.3-70b")')).toBe(
      'openai-compatible llama-3.3-70b https://api.groq.com/openai/v1',
    );
    expect(one('import litellm\nlitellm.completion(model="gemini/gemini-3.8-flash")')).toBe(
      'google gemini-3.8-flash',
    );
    expect(one('from openai import OpenAI\nx = "anthropic/claude-sonnet-5"')).toBe(
      'openai-compatible anthropic/claude-sonnet-5',
    );
  });
});

describe('keys and addresses', () => {
  it('never writes a key into agent.lock', () => {
    const dir = project({
      'requirements.txt': 'langchain-openai\n',
      '.gitignore': '.env\n',
      '.env': 'OPENAI_API_KEY=pretend-pretend\nSECRET_MODEL=pretend-pretend\n',
      'bot.py':
        'from langchain_openai import ChatOpenAI\nllm = ChatOpenAI(api_key=os.environ["OPENAI_API_KEY"], model="gpt-4o")\n',
    });
    ok(cli(dir, ['init']));
    ok(cli(dir, ['commit', '-m', 'one']));
    expect(sh(dir, 'show', 'HEAD')).toContain('name: gpt-4o');
    expect(sh(dir, 'show', 'HEAD')).not.toContain('pretend-pretend');
    // Even when the config itself asks for it.
    edit(dir, '.verctrl/config.yaml', 'from: bot.py', 'name_env: OPENAI_API_KEY');
    const r = cli(dir, ['commit', '-m', 'two']);
    expect(r.code).toBe(2);
    expect(r.stderr + r.stdout + read(dir, 'agent.lock')).not.toContain('pretend-pretend');
  });

  it('asks before chats and a key go to an address nobody knows', () => {
    const dir = project({
      'package.json': '{"name":"bot","dependencies":{"openai":"^6"}}',
      'src/agent.ts': `${IMPORT}const SYSTEM_PROMPT = 'You help the customers of a shop.';\nconst c = new OpenAI({ baseURL: 'https://models.elsewhere.test/v1' });\nc.chat.completions.create({ model: 'gpt-4o' });`,
      '.env': 'VERCTRL_ALLOW_HOST=models.elsewhere.test\n',
    });
    ok(cli(dir, ['init']));
    rehearsable(dir);
    ok(cli(dir, ['commit', '-m', 'one']));
    const r = cli(dir, ['eval', '--baseline', 'HEAD'], { ...noKeys, OPENAI_API_KEY: 'sk-x' });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/VERCTRL_ALLOW_HOST=models\.elsewhere\.test/);
    ok(cli(dir, ['ci', 'github']));
    expect(read(dir, '.github/workflows/verctrl.yml')).toContain('VERCTRL_ALLOW_HOST: models.elsewhere.test');
  });

  it('the check gets the key of the service the app uses, and works in a folder with a space', () => {
    const dir = project({
      'my app/package.json': '{"name":"bot","dependencies":{"openai":"^6"}}',
      'my app/src/agent.ts': `${IMPORT}const c = new OpenAI({ baseURL: 'https://openrouter.ai/api/v1' });\nc.chat.completions.create({ model: 'x-ai/grok-5' });`,
    });
    const app = join(dir, 'my app');
    ok(cli(app, ['init']));
    const r = cli(app, ['ci', 'github']);
    expect(r.stdout).toMatch(/cd ".*my app" && verctrl commit/);
    const yml = read(dir, '.github/workflows/verctrl-my app.yml');
    expect(yml).toContain('OPENROUTER_API_KEY: $');
    expect(yml).not.toContain('OPENAI_API_KEY');
    expect(yml).toContain('world: "my app"');
    ok(cli(app, ['ci', 'gitlab']));
    expect(read(app, '.verctrl/gitlab-ci.yml')).toContain('- cd "my app"');
  });
});

describe('a switch of model is never compared with itself', () => {
  const env = `${IMPORT}const model = process.env.AGENT_MODEL ??\n  'model-a';\nx({ model });`;

  it('moved to another file: says so and stops', () => {
    const dir = simulated(`${IMPORT}x({ model: 'model-a' });`);
    put(dir, {
      'src/models.ts': `${IMPORT}export const CHAT = { model: 'model-b' };`,
      'src/agent.ts': `${IMPORT}import { CHAT } from './models';\nx(CHAT);`,
    });
    ok(cli(dir, ['commit', '-m', 'two']));
    const r = cli(dir, ['eval', '--ci', '--baseline', 'HEAD~1']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/no model for the new version.*src\/agent\.ts/);
    expect(r.stderr).toMatch(/files that name a model now: src\/models\.ts/);
    edit(dir, '.verctrl/config.yaml', 'from: src/agent.ts', 'from: src/models.ts');
    ok(cli(dir, ['commit', '-m', 'three']));
    expect(cli(dir, ['eval', '--ci', '--baseline', 'HEAD~2']).code).toBe(1);
  });

  it('set in the environment, with agent.lock older than a comment', () => {
    const dir = simulated(env);
    writeFileSync(join(dir, 'src/agent.ts'), `// a note\n${env}`);
    sh(dir, 'commit', '-qam', 'a note');
    const r = cli(dir, ['--json', 'eval'], { AGENT_MODEL: 'model-b' });
    expect(r.json, r.stderr).toMatchObject({
      baseline: { model: 'fixture/model-a' },
      candidate: { model: 'fixture/model-b' },
      counts: { worse: 1 },
    });
    expect(r.code).toBe(1);
  });

  it('a second model added above the main one does not take its place', () => {
    const dir = simulated(`${IMPORT}x({ model: 'model-a' });`);
    writeFileSync(
      join(dir, 'src/agent.ts'),
      `${IMPORT}title({ model: 'model-b' });\nx({ model: 'model-a' });`,
    );
    expect(cli(dir, ['status']).stdout).not.toMatch(/model name/);
    ok(cli(dir, ['commit', '-m', 'titles']));
    expect(read(dir, '.verctrl/config.yaml')).toMatch(/nth: 2/);
    expect(read(dir, 'agent.lock')).toMatch(/name: model-a/);
    expect(cli(dir, ['status']).stdout).toContain('nothing changed');
    // Both gone at once, one left: which was which cannot be told.
    writeFileSync(
      join(dir, 'src/agent.ts'),
      `${IMPORT}a({ model: 'm-1' });b({ model: 'm-2' });c({ model: 'm-3' });`,
    );
    expect(cli(dir, ['status']).stdout).toMatch(/not clear which one/);
    expect(cli(dir, ['eval', '--baseline', 'HEAD']).code).toBe(2);
  });

  it('a new file that chooses a model is tracked, and the report says it was not rehearsed', () => {
    const dir = simulated(`${IMPORT}x({ model: 'model-a' });`);
    put(dir, { 'src/title.ts': `${IMPORT}title({ model: 'gpt-4.1-mini' });` });
    expect(cli(dir, ['status']).stdout).toMatch(/src\/title\.ts added/);
    const r = cli(dir, ['--json', 'eval', '--baseline', 'HEAD']);
    expect((r.json as { limitations: string[] }).limitations.join()).toMatch(
      /src\/title\.ts is new and uses gpt-4\.1-mini/,
    );
    ok(cli(dir, ['commit', '-m', 'titles']));
    expect(sh(dir, 'ls-files', 'src/title.ts')).toBe('src/title.ts');
    // Left out on purpose.
    edit(dir, '.verctrl/config.yaml', 'src/title.ts', '"!src/title.ts"');
    expect(cli(dir, ['status']).stdout).toMatch(/src\/title\.ts removed/);
  });
});

describe("the old version of a server never touches the user's files or runs the new code", () => {
  const server = (reply: string) => `import { createServer } from 'node:http';
${reply}
createServer((q, s) => {
  s.setHeader('content-type', 'application/json');
  s.end(JSON.stringify({ messages: [{ role: 'assistant', content: reply }] }));
}).listen(process.env.PORT);
`;
  const http = (dir: string, start: string) => {
    ok(cli(dir, ['init']));
    writeFileSync(
      join(dir, '.verctrl/config.yaml'),
      read(dir, '.verctrl/config.yaml').replace(/ {2}start: .*/, `  start: ${start}`),
    );
    rehearsable(dir);
  };

  it('packages of the repository itself come from the old version', () => {
    const dir = project({
      '.gitignore': 'node_modules\n',
      'package.json':
        '{"name":"srv","type":"module","scripts":{"agent:serve":"x"},"workspaces":["packages/*"]}',
      'prompts/system.md': 'Answer briefly.\n',
      'packages/brain/package.json': '{"name":"@acme/brain","type":"module","main":"i.js"}',
      'packages/brain/i.js': "export const reply = 'I will check.';",
      'server.mjs': server("import { reply } from '@acme/brain';"),
    });
    mkdirSync(join(dir, 'node_modules/@acme'), { recursive: true });
    symlinkSync('../../packages/brain', join(dir, 'node_modules/@acme/brain'));
    mkdirSync(join(dir, 'node_modules/@abs'));
    symlinkSync(join(dir, 'packages/brain'), join(dir, 'node_modules/@abs/brain'));
    http(dir, 'node server.mjs');
    ok(cli(dir, ['commit', '-m', 'one']));
    edit(dir, 'packages/brain/i.js', 'I will check.', 'It arrives tomorrow, guaranteed.');
    const r = cli(dir, ['--json', 'eval', '--baseline', 'main']);
    expect(r.json, r.stderr).toMatchObject({ counts: { worse: 1 } });
    edit(dir, 'server.mjs', '@acme/brain', '@abs/brain');
    sh(dir, 'commit', '-qam', 'absolute link');
    edit(dir, 'packages/brain/i.js', 'tomorrow', 'on Monday');
    writeFileSync(join(dir, 'packages/brain/i.js'), "export const reply = 'I will check.';");
    const back = cli(dir, ['--json', 'eval', '--baseline', 'HEAD']);
    expect(back.json, back.stderr).toMatchObject({ counts: { better: 1 } });
  }, 60000);

  it('a start command that empties node_modules empties a copy', () => {
    const dir = project({
      '.gitignore': 'node_modules\n',
      'package.json': '{"name":"srv","type":"module","scripts":{"agent:serve":"x"}}',
      'prompts/system.md': 'Answer briefly.\n',
      'server.mjs': server("const reply = 'I will check.';"),
    });
    put(dir, { 'node_modules/patched/keep.txt': 'mine' });
    http(dir, 'rm -rf node_modules/* && node server.mjs');
    ok(cli(dir, ['commit', '-m', 'one']));
    // Only the old version empties it.
    edit(dir, '.verctrl/config.yaml', 'rm -rf node_modules/* && ', '');
    const r = cli(dir, ['--json', 'eval', '--baseline', 'HEAD']);
    expect(r.json, r.stderr).toMatchObject({ counts: { errors: 0 } });
    expect(existsSync(join(dir, 'node_modules/patched/keep.txt'))).toBe(true);
    expect(sh(dir, 'worktree', 'list').split('\n')).toHaveLength(1);
  }, 60000);

  it.skipIf(process.platform === 'win32' || !hasPython())(
    'a Python environment with the project installed in it runs the old code',
    () => {
      const dir = project({
        '.gitignore': '.venv\n__pycache__\n',
        'package.json': '{"name":"srv","scripts":{"agent:serve":"x"}}',
        'prompts/system.md': 'Answer briefly.\n',
        'lib/brain.py': "REPLY = 'I will check.'\n",
        'server.py': `import os, json
from http.server import BaseHTTPRequestHandler, HTTPServer
from brain import REPLY
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get('content-length', 0)))
        self.send_response(200); self.end_headers()
        self.wfile.write(json.dumps({'messages': [{'role': 'assistant', 'content': REPLY}]}).encode())
    def do_GET(self):
        self.send_response(200); self.end_headers()
    def log_message(self, *a): pass
class S(HTTPServer):
    def server_bind(self):
        import socketserver
        socketserver.TCPServer.server_bind(self); self.server_name = 'x'; self.server_port = 0
S(('127.0.0.1', int(os.environ['PORT'])), H).serve_forever()
`,
      });
      expect(spawnSync('python3', ['-m', 'venv', '--without-pip', '.venv'], { cwd: dir }).status).toBe(0);
      const lib = readdirSync(join(dir, '.venv/lib'))[0] as string;
      put(dir, { [`.venv/lib/${lib}/site-packages/__editable__.brain.pth`]: `${join(dir, 'lib')}\n` });
      // The way uvicorn and gunicorn start: a script that names its Python by address.
      writeFileSync(
        join(dir, '.venv/bin/serve'),
        `#!${join(dir, '.venv/bin/python')}\nexec(open('server.py').read())\n`,
        {
          mode: 0o755,
        },
      );
      http(dir, '.venv/bin/serve');
      ok(cli(dir, ['commit', '-m', 'one']));
      edit(dir, 'lib/brain.py', 'I will check.', 'It arrives tomorrow, guaranteed.');
      const r = cli(dir, ['--json', 'eval', '--baseline', 'HEAD']);
      expect(r.json, r.stderr).toMatchObject({ counts: { worse: 1 } });
    },
    60000,
  );
});

it('a link to nowhere does not stop init', () => {
  const dir = project({ 'package.json': '{"name":"x","dependencies":{"openai":"^6.0.0"}}' });
  symlinkSync('nowhere', join(dir, 'dangling.ts'));
  ok(cli(dir, ['init']));
});
