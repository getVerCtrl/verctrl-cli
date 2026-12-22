import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cli, copyToTemp, EXAMPLES } from './helpers.js';

const SAMPLES = ['anthropic-agent', 'openai-agent', 'http-agent'];
const PROMPT: Record<string, string> = {
  'anthropic-agent': 'prompts/system.md',
  'openai-agent': 'instructions/support.prompt.md',
  'http-agent': 'prompts/system.md',
};

describe.each(SAMPLES)('init and commit on %s (M1 acceptance)', (name) => {
  it('produces stable hashes, and a prompt edit changes only the prompt', () => {
    const a = copyToTemp(join(EXAMPLES, 'samples', name));
    const b = copyToTemp(join(EXAMPLES, 'samples', name));
    const env = { AGENT_MODEL: 'some-model' };
    const ia = cli(a, ['--json', 'init'], env);
    const ib = cli(b, ['--json', 'init'], env);
    expect(ia.code, ia.stderr).toBe(0);
    expect(ib.code, ib.stderr).toBe(0);
    const ha = (ia.json as { hash: string }).hash;
    expect(ha).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((ib.json as { hash: string }).hash).toBe(ha);
    // Committing again without changes keeps the hash.
    expect((cli(a, ['--json', 'commit'], env).json as { hash: string; changed: boolean }).changed).toBe(
      false,
    );

    appendFileSync(join(a, PROMPT[name] as string), 'Always be kind.\n');
    const after = cli(a, ['--json', 'diff', ha.slice(7, 19)], env);
    expect(after.code, after.stderr).toBe(0);
    const paths = (after.json as { diff: { path: string }[] }).diff.map((d) => d.path);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((p) => p.startsWith('prompt.'))).toBe(true);
  });
});

describe('init detection', () => {
  it('detects the runtime and the tool formats', () => {
    const o = copyToTemp(join(EXAMPLES, 'samples', 'openai-agent'));
    cli(o, ['init'], { AGENT_MODEL: 'm' });
    const cfg = readFileSync(join(o, '.verctrl', 'config.yaml'), 'utf8');
    expect(cfg).toContain('kind: openai-chat');
    expect(cfg).toContain('instructions/support.prompt.md');
    const h = copyToTemp(join(EXAMPLES, 'samples', 'http-agent'));
    cli(h, ['init'], { AGENT_MODEL: 'm' });
    expect(readFileSync(join(h, '.verctrl', 'config.yaml'), 'utf8')).toContain('kind: http');
  });

  it('succeeds on an empty directory and says what to fill in', () => {
    const e = copyToTemp(join(EXAMPLES, 'samples', 'anthropic-agent'), (p) => !/prompts|tools|src/.test(p));
    const r = cli(e, ['init']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('TODO');
  });
});
