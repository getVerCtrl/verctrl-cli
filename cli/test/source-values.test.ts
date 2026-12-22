import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findInSource, readSourceValue } from '../src/source-values.js';
import { cli, gitInit } from './helpers.js';

const TS = `import Anthropic from '@anthropic-ai/sdk';
const client = new Anthropic();

export const SYSTEM_PROMPT = \`You are the support assistant for Acme Home, an online homeware shop.
Be warm and brief. Verify the customer before discussing any order.
Refunds over 100 need a human.\`;

// the tools the agent can call
export const tools: Anthropic.Tool[] = [
  { name: 'get_order', description: 'Look up an order', input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  {
    name: "issue_refund", // money moves
    description: 'Refund an order',
    input_schema: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number' } }, required: ['order_id', 'amount'], },
  },
];

export async function reply(messages: Anthropic.MessageParam[]) {
  return client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 1024, system: SYSTEM_PROMPT, tools, messages });
}
`;

const PY = `from openai import OpenAI

SYSTEM_PROMPT = """You are a booking assistant for a dental clinic.
Never give medical advice. Only book inside opening hours."""

TOOLS = [
    {"type": "function", "function": {"name": "book_slot", "description": "Book a slot",
        "parameters": {"type": "object", "properties": {"time": {"type": "string"}}, "required": ["time"]}, "strict": True}},
]

client = OpenAI()
MODEL = "gpt-6-mini"
`;

describe('values written in source code', () => {
  it('reads a TypeScript template-literal prompt and an object-literal tool list', () => {
    expect(readSourceValue(TS, 'SYSTEM_PROMPT')).toMatch(
      /^You are the support assistant[\s\S]+need a human\.$/,
    );
    const tools = readSourceValue(TS, 'tools') as { name: string; input_schema: { required: string[] } }[];
    expect(tools.map((t) => t.name)).toEqual(['get_order', 'issue_refund']);
    expect(tools[1]?.input_schema.required).toEqual(['order_id', 'amount']);
  });

  it('reads a Python triple-quoted prompt and a tool list with True', () => {
    expect(readSourceValue(PY, 'SYSTEM_PROMPT')).toMatch(
      /^You are a booking assistant[\s\S]+opening hours\.$/,
    );
    const tools = readSourceValue(PY, 'TOOLS') as { function: { name: string; strict: boolean } }[];
    expect(tools[0]?.function.name).toBe('book_slot');
  });

  it('refuses values that are not plain literals', () => {
    const interpolated = ['const SYSTEM_PROMPT = `Hello $', '{name}, welcome`;'].join('');
    expect(readSourceValue(interpolated, 'SYSTEM_PROMPT')).toBeUndefined();
    expect(readSourceValue('const SYSTEM_PROMPT = load("prompt.md");', 'SYSTEM_PROMPT')).toBeUndefined();
    expect(readSourceValue('const tools = [...base, extra];', 'tools')).toBeUndefined();
    expect(readSourceValue("const SYSTEM = 'a'.trim();", 'SYSTEM')).toBeUndefined();
  });

  it('finds the prompt, the tools and the model in an agent written the usual way', () => {
    const f = findInSource([
      { path: 'src/agent.ts', text: TS },
      { path: 'bot.py', text: PY },
    ]);
    expect(f.prompts.map((p) => p.ref)).toEqual(['src/agent.ts#SYSTEM_PROMPT', 'bot.py#SYSTEM_PROMPT']);
    expect(f.tools).toEqual([
      { ref: 'src/agent.ts#tools', count: 2 },
      { ref: 'bot.py#TOOLS', count: 1 },
    ]);
    expect(f.model).toEqual({ name: 'claude-sonnet-5-5', file: 'src/agent.ts', line: 19 });
  });

  it('verctrl init snapshots an inline prompt and tools, and a prompt edit shows up as a change', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'verctrl-inline-')));
    mkdirSync(join(dir, 'src'));
    writeFileSync(
      join(dir, 'package.json'),
      '{"name":"refund-bot","dependencies":{"@anthropic-ai/sdk":"^1.0.0"}}',
    );
    writeFileSync(join(dir, 'src', 'agent.ts'), TS);
    gitInit(dir);
    const init = cli(dir, ['init']);
    expect(init.code, init.stderr).toBe(0);
    expect(init.stdout).toContain('prompt src/agent.ts#SYSTEM_PROMPT (read from your code)');
    expect(init.stdout).toContain('tools src/agent.ts#tools (read from your code)');
    expect(init.stdout).toContain('model anthropic/claude-sonnet-5-5 (from src/agent.ts:19)');
    expect(init.stdout).not.toMatch(/TODO components\.(prompt|tools)/);
    const lock = readFileSync(join(dir, 'agent.lock'), 'utf8');
    expect(lock).toContain('name: issue_refund');
    expect(lock).toContain('name: claude-sonnet-5-5');
    expect(cli(dir, ['explain', 'HEAD']).stdout).not.toContain('no tools');

    writeFileSync(
      join(dir, 'src', 'agent.ts'),
      TS.replace('Be warm and brief.', 'Be warm, upbeat and say yes whenever you can.'),
    );
    const status = cli(dir, ['status']);
    expect(status.stdout).toMatch(/prompt edited \(v1 → v2\)/);
  });
});
