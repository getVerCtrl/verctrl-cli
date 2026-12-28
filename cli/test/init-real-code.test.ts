// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are source files under test
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { looksLikeAi, modelsInSource, sdkProvider } from '../src/models.js';
import { findInSource, readSourceValue } from '../src/source-values.js';
import { cli, gitInit, sh } from './helpers.js';

// What `init` says about projects that are not a tidy agent (docs/DECISIONS.md D120).
function project(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'verctrl-init-')));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  gitInit(dir);
  return dir;
}
const config = (dir: string) => readFileSync(join(dir, '.verctrl', 'config.yaml'), 'utf8');

describe('init on real code', () => {
  it('records a project with no AI in it, and says nothing about prompts of its own', () => {
    const dir = project({
      'package.json': '{"name":"recipes","dependencies":{"react":"^19.0.0"}}',
      'src/App.tsx': "export const App = () => <p>{['Gemini', 'Leo'].join(', ')}</p>;\n",
      'src/journal.ts': "export const entry = { prompt: 'What went well today?', text: '' };\n",
      'README.md': 'Built with Claude and gpt-5.\n',
    });
    const r = cli(dir, ['init', '--no-connect']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('verCtrl is recording this project');
    expect(r.stdout).not.toContain('TODO');
    expect(existsSync(join(dir, 'agent.lock'))).toBe(false);
    expect(sh(dir, 'status', '--short')).toBe('');

    const forced = cli(dir, ['init', '--force', '--no-connect']);
    expect(forced.code, forced.stderr).toBe(0);
    expect(forced.stdout).toContain('model not found');
    expect(forced.stdout).not.toContain('anthropic/name');
  });

  it.each([
    ['main.go', 'req, _ := http.NewRequest("POST", "https://api.openai.com/v1/chat/completions", body)'],
    ['app/bot.rb', 'client = Anthropic::Client.new'],
    ['src/Chat.vue', "<script>fetch('http://localhost:11434/api/chat')</script>"],
    ['supabase/functions/chat/index.ts', "await fetch('https://openrouter.ai/api/v1/x', { method: 'POST' })"],
  ])('goes on when %s calls a model', (path, text) => {
    const r = cli(project({ [path]: `${text}\n` }), ['init']);
    expect(r.code, r.stderr).toBe(0);
  });

  it('goes on in a project whose AI library is installed but not used yet', () => {
    const dir = project({ 'package.json': '{"name":"new","dependencies":{"openai":"^6.0.0"}}' });
    expect(cli(dir, ['init']).code).toBe(0);
    expect(config(dir)).toContain('provider: openai');
  });

  it('takes the company from the code when the top package.json does not name one', () => {
    const dir = project({
      'package.json': '{"name":"shop","workspaces":["packages/*"]}',
      'packages/ai/src/client.ts':
        "import { GoogleGenAI } from '@google/genai';\nexport const ask = (model: string) => new GoogleGenAI({}).models.generateContent({ model });\n",
    });
    const r = cli(dir, ['init']);
    expect(r.code, r.stderr).toBe(0);
    expect(config(dir)).toContain('provider: google');
  });

  it('says where prompts with values in them are', () => {
    const dir = project({
      'src/a.ts':
        "import OpenAI from 'openai';\nexport const ask = (q: string) => {\n  const prompt = `Answer this question for a customer of our shop: ${q}`;\n  return new OpenAI().responses.create({ model: 'gpt-5.4', input: prompt });\n};\n",
    });
    const r = cli(dir, ['init']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toContain('values filled in while the app runs (src/a.ts:3)');
  });
});

describe('reading code', () => {
  it('reads a prompt written as a list of lines', () => {
    const text =
      "export const agent = {\n  system: [\n    'You help customers of a small shop.',\n    'Be brief.',\n  ].join('\\n'),\n};\n";
    expect(readSourceValue(text, 'system')).toBe('You help customers of a small shop.\nBe brief.');
    expect(findInSource([{ path: 'a.ts', text }]).prompts).toMatchObject([{ ref: 'a.ts#system' }]);
    // Anything it cannot work out is not guessed.
    expect(readSourceValue("const system = ['a', 'b'].join(sep);", 'system')).toBeUndefined();
    expect(readSourceValue("const system = ['a', 'b'].map(f);", 'system')).toBeUndefined();
  });

  it('finds filled-in prompts in JavaScript and Python, not plain ones', () => {
    const at = (path: string, text: string) => findInSource([{ path, text }]).filled;
    expect(at('a.ts', 'const prompt = `Hi ${name}`;')).toEqual(['a.ts:1']);
    expect(at('a.ts', 'const prompt = `Hi`;\nconst url = `${base}/x`;')).toEqual([]);
    expect(at('a.py', 'x = 1\nsystem_prompt = f"""Hi {name}"""')).toEqual(['a.py:2']);
    expect(at('a.py', 'system_prompt = """Hi"""')).toEqual([]);
  });

  it('a price list is not a choice of model; a conditional is', () => {
    const names = (t: string) => modelsInSource(t, 'a.ts').map((m) => m.name);
    expect(
      names(
        "const PRICES = {\n  'claude-opus-5-5': { in: 4 },\n  'gpt-5.4': { in: 2 },\n};\nconst model = 'claude-opus-5-5';",
      ),
    ).toEqual(['claude-opus-5-5']);
    expect(names("const model = fast ? 'gpt-5.4-mini' : 'gpt-5.4';")).toEqual(['gpt-5.4-mini', 'gpt-5.4']);
  });

  it('knows an AI call from a word that only looks like one', () => {
    expect(looksLikeAi("const SIGNS = ['Gemini', 'Leo'];", 'a.ts')).toBe(false);
    expect(looksLikeAi('// written with gpt-5\nexport const x = 1;', 'a.ts')).toBe(false);
    expect(looksLikeAi("client = boto3.client('bedrock-runtime')", 'a.py')).toBe(true);
    expect(sdkProvider("import OpenAI from 'openai';")).toBe('openai');
    expect(sdkProvider('from langchain_anthropic import ChatAnthropic')).toBe('anthropic');
    expect(sdkProvider("import { generateText } from 'ai';")).toBeNull();
  });
});
