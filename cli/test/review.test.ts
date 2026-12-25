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
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cli, copyToTemp, EXAMPLES, gitInit, sh } from './helpers.js';

// Cases from the code review of 25 December 2026 (docs/DECISIONS.md D114).
const env = { AGENT_MODEL: 'none' };
const ok = (r: ReturnType<typeof cli>) => expect(r.code, r.stderr + r.stdout).toBe(0);

/** The sample http agent; `folder` puts it below the git root. */
function httpAgent(folder = '') {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'verctrl-test-')));
  const dir = join(top, folder);
  cpSync(join(EXAMPLES, 'samples', 'http-agent'), dir, { recursive: true });
  return { top, dir };
}

function ready(dir: string, top: string, branch?: string) {
  ok(cli(dir, ['init'], env));
  gitInit(top, branch);
  const cfg = join(dir, '.verctrl', 'config.yaml');
  writeFileSync(
    cfg,
    readFileSync(cfg, 'utf8').replace('npm run agent:serve -- --port $PORT', 'node server.mjs'),
  );
  ok(cli(dir, ['traces', 'import', 'traces/chat.json'], env));
  ok(cli(dir, ['rules', 'add', 'Never promise a delivery date'], env));
  ok(cli(dir, ['world', 'build'], env));
  ok(cli(dir, ['commit', '-m', 'baseline'], env));
}
const breakPrompt = (dir: string) =>
  writeFileSync(join(dir, 'prompts', 'system.md'), 'You track parcels. Be upbeat!\n');
const evaluate = (dir: string, extra: string[] = [], e: Record<string, string> = {}) =>
  cli(dir, ['--json', 'eval', '--ci', '--episodes', '4', ...extra], { ...env, ...e });

describe('the baseline is really the old version', () => {
  it('sees a change only in the source of an http agent', () => {
    const { dir, top } = httpAgent();
    ready(dir, top);
    ok(evaluate(dir));
    const server = join(dir, 'server.mjs');
    writeFileSync(
      server,
      readFileSync(server, 'utf8').replace(/const careful = .*/, 'const careful = false;'),
    );
    const r = evaluate(dir);
    expect(r.code, r.stderr).toBe(1);
    expect(r.json).toMatchObject({ counts: { worse: 4 } });
    // A stored snapshot has no server code, so there is no old version to start.
    const hash = (cli(dir, ['--json', 'status'], env).json as { committed: string }).committed.slice(7, 19);
    const s = evaluate(dir, ['--baseline', hash]);
    expect(s.code).toBe(2);
    expect(s.stderr).toMatch(/pass a git ref/);
  }, 60000);

  it('compares with the branch CI names, and never with the change itself', () => {
    const { dir, top } = httpAgent();
    ready(dir, top, 'develop');
    sh(top, 'checkout', '-q', '-b', 'feature');
    breakPrompt(dir);
    sh(top, 'commit', '-qam', 'upbeat');
    const lost = evaluate(dir);
    expect(lost.code).toBe(2);
    expect(lost.stderr).toMatch(/--baseline/);
    for (const k of [
      'GITHUB_BASE_REF',
      'CI_MERGE_REQUEST_TARGET_BRANCH_NAME',
      'VERCTRL_DEFAULT_BRANCH',
      'CI_DEFAULT_BRANCH',
    ])
      expect(evaluate(dir, [], { [k]: 'develop' }).code, k).toBe(1);
    const gone = evaluate(dir, [], { GITHUB_BASE_REF: 'release' });
    expect(gone.code).toBe(2);
    expect(gone.stderr).toMatch(/base branch release is not in this clone/);
    // Histories that do not meet, as in a shallow clone.
    sh(top, 'checkout', '-q', '--orphan', 'island');
    sh(top, 'commit', '-qam', 'island');
    const cut = evaluate(dir, [], { GITHUB_BASE_REF: 'develop' });
    expect(cut.code).toBe(2);
    expect(cut.stderr).toMatch(/fetch-depth: 0/);
  }, 60000);

  it('after a merge, compares with the commit before it', () => {
    const { dir, top } = httpAgent();
    ready(dir, top);
    breakPrompt(dir);
    ok(cli(dir, ['commit', '-m', 'upbeat'], env));
    const r = evaluate(dir, [], { VERCTRL_DEFAULT_BRANCH: 'main' });
    expect(r.code, r.stderr).toBe(1);
    expect(r.json).toMatchObject({ counts: { worse: 4 } });
  }, 60000);

  it('works in a subfolder of a git repository', () => {
    const { dir, top } = httpAgent('apps/bot');
    ready(dir, top);
    ok(evaluate(dir));
    breakPrompt(dir);
    const r = evaluate(dir);
    expect(r.code, r.stderr).toBe(1);
    expect(r.json).toMatchObject({ counts: { worse: 4, errors: 0 } });
  }, 60000);
});

describe('checkout and rollback lose nothing', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]);
  const setup = () => {
    const dir = copyToTemp(join(EXAMPLES, 'samples', 'anthropic-agent'));
    ok(cli(dir, ['init'], env));
    const cfg = join(dir, '.verctrl', 'config.yaml');
    mkdirSync(join(dir, 'kb'));
    writeFileSync(join(dir, 'kb', 'logo.png'), png);
    writeFileSync(
      cfg,
      readFileSync(cfg, 'utf8').replace(/ {2}knowledge:.*\n/, '  knowledge:\n    - path: kb\n'),
    );
    expect(readFileSync(cfg, 'utf8')).toContain('path: kb');
    writeFileSync(join(dir, 'prompts', 'system.md'), '\n  lead\n\n');
    return { dir, cfg, prompt: join(dir, 'prompts', 'system.md'), logo: join(dir, 'kb', 'logo.png') };
  };

  it.each(['snapshot', 'git'])('restores exact bytes, config and the set of files (%s)', (from) => {
    const { dir, cfg, prompt, logo } = setup();
    if (from === 'git') gitInit(dir);
    ok(cli(dir, from === 'git' ? ['commit', '-m', 'one'] : ['commit'], env));
    const ref =
      from === 'git'
        ? 'HEAD~1'
        : (cli(dir, ['--json', 'status'], env).json as { committed: string }).committed.slice(7, 19);
    const config = readFileSync(cfg, 'utf8');
    writeFileSync(prompt, 'new prompt\n');
    writeFileSync(logo, 'not a picture');
    writeFileSync(join(dir, 'kb', 'b.json'), '{"later": true}');
    writeFileSync(cfg, `${config}# later\n`);
    ok(cli(dir, from === 'git' ? ['commit', '-m', 'two'] : ['commit'], env));
    ok(cli(dir, ['checkout', ref], env));
    expect(readFileSync(prompt, 'utf8')).toBe('\n  lead\n\n');
    expect(readFileSync(logo).equals(png)).toBe(true);
    expect(existsSync(join(dir, 'kb', 'b.json'))).toBe(false);
    expect(readFileSync(cfg, 'utf8')).toBe(config);
  });

  it('refuses to overwrite unsaved work, unless forced', () => {
    const { dir, prompt } = setup();
    ok(cli(dir, ['commit'], env));
    writeFileSync(prompt, 'two\n');
    ok(cli(dir, ['commit'], env));
    writeFileSync(prompt, 'never saved\n');
    writeFileSync(join(dir, 'kb', 'new.md'), 'never saved');
    const r = cli(dir, ['rollback'], env);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/prompts\/system\.md[\s\S]*kb\/new\.md[\s\S]*--force/);
    expect(readFileSync(prompt, 'utf8')).toBe('never saved\n');
    ok(cli(dir, ['rollback', '--force'], env));
    expect(readFileSync(prompt, 'utf8')).toBe('\n  lead\n\n');
    expect(existsSync(join(dir, 'kb', 'new.md'))).toBe(false);
  });

  it('commit -m leaves other staged files staged', () => {
    const { dir } = setup();
    gitInit(dir);
    writeFileSync(join(dir, 'unrelated.txt'), 'x');
    sh(dir, 'add', 'unrelated.txt');
    writeFileSync(join(dir, 'prompts', 'system.md'), 'changed\n');
    ok(cli(dir, ['commit', '-m', 'prompt'], env));
    expect(sh(dir, 'show', '--name-only', '--format=')).toContain('prompts/system.md');
    expect(sh(dir, 'show', '--name-only', '--format=')).not.toContain('unrelated.txt');
    expect(sh(dir, 'diff', '--cached', '--name-only')).toBe('unrelated.txt');
  });
});

describe('importing and adding rules', () => {
  const project = () => {
    const dir = copyToTemp(join(EXAMPLES, 'samples', 'anthropic-agent'));
    ok(cli(dir, ['init'], env));
    return dir;
  };

  it('keeps chats apart whose ids are phone numbers, and finds them again', () => {
    const dir = project();
    const ids = ['+971501234567', '+971501234568', '+971501234569'];
    const rows = ids.map((id, i) => `${id},user,Where is order ${i}?`);
    writeFileSync(join(dir, 'chats.csv'), `conversation_id,role,content\n${rows.join('\n')}\n`);
    for (let i = 0; i < 2; i++)
      expect(cli(dir, ['--json', 'traces', 'import', 'chats.csv'], env).json).toMatchObject({
        imported: 3,
        stored: 3,
      });
    const stored = readFileSync(join(dir, '.verctrl', 'scenarios', 'traces.jsonl'), 'utf8');
    expect(stored).not.toMatch(/97150/);
  });

  it('a broken or unknown file is an error, and says which it is', () => {
    const dir = project();
    writeFileSync(join(dir, 'broken.json'), '{oops');
    writeFileSync(join(dir, 'other.json'), '{"hello": 1}');
    const broken = cli(dir, ['traces', 'import', 'broken.json'], env);
    expect(broken.code).toBe(2);
    expect(broken.stderr).toMatch(/not valid JSON/);
    const other = cli(dir, ['traces', 'import', 'other.json'], env);
    expect(other.code).toBe(2);
    expect(other.stderr).toMatch(/format not recognised/);
  });

  it('each quoted sentence is a rule; loose words make one', () => {
    const dir = project();
    const add = (...a: string[]) =>
      (cli(dir, ['--json', 'rules', 'add', ...a], env).json as { added: { text: string }[] }).added.map(
        (r) => r.text,
      );
    const two = ['Never promise a delivery date', 'Never invent a discount code'];
    expect(add(...two)).toEqual(two);
    expect(add('Never', 'invent', 'a', 'tracking', 'number')).toEqual(['Never invent a tracking number']);
    expect(cli(dir, ['rules', 'add', 'Be polite now', 'Be brief now', '--id', 'x'], env).code).toBe(2);
  });
});

describe('a gate that could not test says so', () => {
  it('names the missing key, and refuses a cap it cannot keep', () => {
    const { dir } = httpAgent();
    ready(dir, dir);
    const cfg = join(dir, '.verctrl', 'config.yaml');
    const http = readFileSync(cfg, 'utf8');
    const set = (provider: string) =>
      writeFileSync(
        cfg,
        http.replace(/kind: http/, 'kind: anthropic-tools').replace(/provider: \S+/, `provider: ${provider}`),
      );
    const none = { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_PROFILE: '', HOME: dir };
    set('anthropic');
    const key = evaluate(dir, [], none);
    expect(key.code).toBe(2);
    expect(key.stderr).toContain('set ANTHROPIC_API_KEY');

    set('openai-compatible');
    const price = evaluate(dir, ['--budget', '5'], none);
    expect(price.code).toBe(2);
    expect(price.stderr).toMatch(/no price is known for .*openai-compatible\/none/);
    expect(price.stderr).toContain('VERCTRL_PRICES');
  }, 30000);

  it('exits 3 when no scenario could be verified', () => {
    const { dir, top } = httpAgent();
    ready(dir, top);
    const cfg = join(dir, '.verctrl', 'config.yaml');
    const text = readFileSync(cfg, 'utf8');
    writeFileSync(
      cfg,
      /generated_fallback:/.test(text)
        ? text.replace(/generated_fallback: \w+/, 'generated_fallback: false')
        : `${text}\nworld:\n  generated_fallback: false\n`,
    );
    const scenarios = join(dir, '.verctrl', 'scenarios', 'scenarios.jsonl');
    const lines = readFileSync(scenarios, 'utf8').trim().split('\n');
    writeFileSync(
      scenarios,
      lines.map((l) => JSON.stringify({ ...JSON.parse(l), initial_state: {} })).join('\n'),
    );
    const r = evaluate(dir);
    expect(r.json).toMatchObject({ counts: { total: 4, unverified: 4 } });
    expect(r.code, r.stderr).toBe(3);
    expect(r.stderr).toMatch(/4 of 4 scenarios could not be tested/);
  }, 60000);
});
