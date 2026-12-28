import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { removeCommand } from '../src/commands/remove.js';
import { makeCtx } from '../src/context.js';
import { moment, wordsOf } from '../src/find.js';
import { maskSecrets } from '../src/history.js';
import { nameFor } from '../src/name.js';
import { gitInit, cli as run, sh } from './helpers.js';

// The history of a project: who changed what, from which prompt (docs/DECISIONS.md D121).
// Made up, and put together here so that a secret scan of this repository stays quiet.
const FAKE = {
  stripe: `sk_test_${'51Habcdef'.repeat(2)}`,
  aws: `AKIA${'ABCDEFGH'.repeat(2)}`,
  token: 'abc'.repeat(4),
};
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), 'verctrl-history-')));
// A home of its own: the AI tools and sessions of the person running these tests are not part of them.
const home = temp();
for (const t of ['claude', 'gemini', 'agy', 'codex', 'cursor', 'copilot']) {
  mkdirSync(join(home, 'bin'), { recursive: true });
  writeFileSync(join(home, 'bin', t), '#!/bin/sh\n');
  chmodSync(join(home, 'bin', t), 0o755);
}
const env = {
  HOME: home,
  USERPROFILE: home,
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
  PATH: `${join(home, 'bin')}:${process.env.PATH}`,
};
const cli = (dir: string, args: string[]) => run(dir, args, env);
const ok = (r: ReturnType<typeof cli>) => {
  expect(r.code, r.stderr + r.stdout).toBe(0);
  return r;
};
const put = (dir: string, p: string, text: string) => {
  mkdirSync(dirname(join(dir, p)), { recursive: true });
  writeFileSync(join(dir, p), text);
};
const read = (dir: string, p: string) => readFileSync(join(dir, p), 'utf8');

function project(git = true, files: Record<string, string> = {}): string {
  const dir = temp();
  for (const [p, t] of Object.entries({ 'src/a.ts': 'one\ntwo\nthree\n', '.gitignore': 'tmp/\n', ...files }))
    put(dir, p, t);
  if (git) gitInit(dir);
  ok(cli(dir, ['init']));
  return dir;
}
/** Runs the hook exactly as the tool would: the command from its settings file, with the payload on stdin. */
function fire(dir: string, tool: string, payload: Record<string, unknown>) {
  const files: Record<string, string> = {
    claude: '.claude/settings.local.json',
    gemini: '.gemini/settings.json',
    antigravity: '.agents/hooks.json',
    codex: '.codex/hooks.json',
    cursor: '.cursor/hooks.json',
    copilot: '.github/hooks/verctrl.json',
  };
  const cfg = JSON.parse(read(dir, files[tool] as string));
  const event = (payload.hook_event_name ?? payload.hookEventName) as string;
  const entry = tool === 'antigravity' ? cfg.verctrl[event][0] : cfg.hooks[event][0];
  const command = (entry.hooks?.[0].command ?? entry.command ?? entry.bash) as string;
  const r = spawnSync(command, {
    cwd: dir,
    shell: true,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  expect(r.status, r.stderr).toBe(0);
  expect(
    existsSync(join(dir, '.verctrl/history/errors.log')) ? read(dir, '.verctrl/history/errors.log') : '',
  ).toBe('');
  return r.stdout;
}
const ask = (dir: string, prompt: string, session = 's1') =>
  fire(dir, 'claude', { hook_event_name: 'UserPromptSubmit', session_id: session, prompt });
const done = (dir: string, session = 's1', more = {}) =>
  fire(dir, 'claude', {
    hook_event_name: 'Stop',
    session_id: session,
    model: 'claude-opus-5-6',
    last_assistant_message: 'Done.',
    ...more,
  });
interface C {
  id: string;
  kind: string;
  tool?: string;
  model?: string;
  prompt?: string;
  note?: string;
  also?: string[];
  continued?: boolean;
  files: { path: string; status: string; added: number | null; removed: number | null }[];
}
const everything = (dir: string, ...a: string[]) =>
  (ok(cli(dir, ['--json', 'log', ...a])).json as { changes: (C & { title?: string })[] }).changes;
/** Without the commits from before the history. */
const log = (dir: string, ...a: string[]): C[] => everything(dir, ...a).filter((c) => c.title === undefined);

describe('recording', () => {
  it('ties each change to its prompt, tool and model, and keeps your own edits apart', () => {
    const dir = project();
    put(dir, 'src/a.ts', 'one\nTWO by hand\nthree\n');
    expect(ask(dir, 'Add a fourth line')).toBe('');
    // However the files are changed: by an edit, a shell command, a move or a delete.
    put(dir, 'src/a.ts', 'one\nTWO by hand\nthree\nfour\n');
    put(dir, 'src/new file.ts', 'x\n');
    expect(done(dir)).toBe('');

    const [ai, you, start] = log(dir);
    expect(ai).toMatchObject({
      kind: 'ai',
      tool: 'Claude Code',
      model: 'claude-opus-5-6',
      prompt: 'Add a fourth line',
    });
    expect(ai?.files).toEqual([
      { path: 'src/a.ts', status: 'M', added: 1, removed: 0 },
      { path: 'src/new file.ts', status: 'A', added: 1, removed: 0 },
    ]);
    expect(you).toMatchObject({ kind: 'you', files: [{ path: 'src/a.ts', added: 1, removed: 1 }] });
    expect(start?.kind).toBe('start');

    const why = ok(cli(dir, ['why', 'src/a.ts:1-4'])).stdout;
    expect(why).toMatch(
      /initial[\s\S]*1 {2}one[\s\S]*you[\s\S]*2 {2}TWO by hand[\s\S]*Add a fourth line[\s\S]*4 {2}four/,
    );
    const show = ok(cli(dir, ['show', (ai as C).id.slice(0, 7)])).stdout;
    expect(show).toContain('+four');
    expect(show).toContain('Done.');
    expect(log(dir, 'src/new file.ts')).toHaveLength(1);
    expect(log(dir, '--model', 'opus')).toHaveLength(1);
    // The project's own git saw none of it.
    expect(sh(dir, 'log', '--format=%s')).toBe('initial');
    expect(sh(dir, 'status', '--short')).toBe('M src/a.ts\n?? "src/new file.ts"');
  });

  it.each([
    [
      'gemini',
      'Gemini CLI',
      { hook_event_name: 'BeforeAgent', session_id: 'g', prompt: 'Do it' },
      {
        hook_event_name: 'AfterAgent',
        session_id: 'g',
        prompt: 'Do it',
        prompt_response: 'ok',
        transcript_path: 'T',
      },
      '{}',
    ],
    [
      'antigravity',
      'Antigravity',
      {
        hookEventName: 'PreInvocation',
        conversationId: 'c',
        invocationNum: 0,
        lastUserInput: 'Do it',
        modelName: 'model-x',
      },
      {
        hookEventName: 'Stop',
        conversationId: 'c',
        lastUserInput: 'Do it',
        modelName: 'model-x',
        fullyIdle: true,
      },
      '{}',
    ],
    [
      'cursor',
      'Cursor',
      {
        hook_event_name: 'beforeSubmitPrompt',
        conversation_id: 'q',
        prompt: 'Do it',
        model: 'model-x',
        cursor_version: '3',
      },
      {
        hook_event_name: 'stop',
        conversation_id: 'q',
        status: 'completed',
        model: 'model-x',
        cursor_version: '3',
      },
      '{}',
    ],
    [
      'copilot',
      'GitHub Copilot',
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'p',
        timestamp: '2026-12-28T10:00:00Z',
        cwd: '.',
        prompt: 'Do it',
      },
      { hook_event_name: 'Stop', session_id: 'p', timestamp: '2026-12-28T10:00:00Z', transcript_path: 'T' },
      '',
    ],
    [
      'codex',
      'Codex',
      { hook_event_name: 'UserPromptSubmit', session_id: 'x', prompt: 'Do it', model: 'model-x' },
      { hook_event_name: 'Stop', session_id: 'x', model: 'model-x' },
      '',
    ],
  ])('records %s', (key, name, before, after, out) => {
    const dir = project();
    const transcript = join(temp(), 't.json');
    writeFileSync(transcript, JSON.stringify({ messages: [{ type: 'gemini', model: 'model-x' }] }));
    expect(fire(dir, key, before)).toBe(out);
    // Antigravity says this before every call of the model.
    if (key === 'antigravity') fire(dir, key, { ...before, invocationNum: 1 });
    put(dir, 'src/a.ts', 'changed\n');
    expect(
      fire(dir, key, 'transcript_path' in after ? { ...after, transcript_path: transcript } : after),
    ).toBe(out);
    expect(log(dir)[0]).toMatchObject({ kind: 'ai', tool: name, model: 'model-x', prompt: 'Do it' });
    expect(log(dir)).toHaveLength(2);
  });

  it('records a prompt once when Cursor or Copilot also starts the hooks of Claude Code', () => {
    const dir = project();
    for (const [key, before, after] of [
      ['cursor', { conversation_id: 'q', cursor_version: '3', model: 'm' }, ['beforeSubmitPrompt', 'stop']],
      ['copilot', { session_id: 'p', timestamp: 'now', model: 'm' }, ['UserPromptSubmit', 'Stop']],
    ] as const) {
      const [begin, end] = after;
      fire(dir, key, { ...before, hook_event_name: begin, prompt: `With ${key}` });
      fire(dir, 'claude', { ...before, hook_event_name: 'UserPromptSubmit', prompt: `With ${key}` });
      put(dir, `${key}.txt`, 'x\n');
      fire(dir, 'claude', { ...before, hook_event_name: 'Stop' });
      fire(dir, key, { ...before, hook_event_name: end });
    }
    expect(log(dir, '--all').map((c) => [c.tool, c.prompt])).toEqual([
      ['GitHub Copilot', 'With copilot'],
      ['Cursor', 'With cursor'],
      [undefined, undefined],
    ]);
  });

  it('keeps apart two tools at once, a prompt that was cut off, and work that goes on by itself', () => {
    const dir = project();
    ask(dir, 'First', 'a');
    put(dir, 'a.txt', '1\n');
    ask(dir, 'Second', 'b');
    put(dir, 'b.txt', '1\n');
    done(dir, 'b');
    done(dir, 'a');
    ask(dir, 'Third, stopped with escape', 'a');
    put(dir, 'c.txt', '1\n');
    ask(dir, 'Fourth', 'a');
    put(dir, 'd.txt', '1\n');
    done(dir, 'a');
    ask(dir, '<task-notification>build finished</task-notification>', 'a');
    put(dir, 'e.txt', '1\n');
    done(dir, 'a');
    const of = (f: string) => log(dir, '--all').find((c) => c.files.some((x) => x.path === f));
    expect(of('a.txt')).toMatchObject({ prompt: 'First' });
    expect(of('b.txt')).toMatchObject({ prompt: 'Second', also: ['Claude Code'] });
    expect(of('c.txt')).toMatchObject({ prompt: 'Third, stopped with escape' });
    expect(of('d.txt')).toMatchObject({ prompt: 'Fourth' });
    expect(of('e.txt')).toMatchObject({ prompt: 'Fourth', continued: true });
  });

  it('does not take your word for an AI: nothing is recorded as yours while one is working', () => {
    const dir = project();
    ask(dir, 'Go');
    put(dir, 'src/a.ts', 'x\n');
    const r = ok(cli(dir, ['log'])).stdout;
    expect(r).toContain('Claude Code is working now');
    expect(cli(dir, ['undo', 'abcd']).code).toBe(2);
    done(dir);
    expect(log(dir)[0]).toMatchObject({ kind: 'ai', prompt: 'Go' });
  });

  it('never keeps secrets, ignored files or big ones, and works without git and in a subfolder', () => {
    const dir = project(false, {
      '.env': 'KEY=abc',
      'config/.env.local': 'K=1',
      '.env.example': 'KEY=',
      'tmp/x': '1',
      'deploy.pem': 'x',
    });
    put(dir, 'big.bin', 'x'.repeat(6 * 1024 * 1024));
    symlinkSync('nowhere', join(dir, 'link'));
    ask(dir, `Use my key ${FAKE.stripe} and password=hunter22 please`);
    put(dir, 'src/a.ts', 'x\n');
    done(dir);
    const kept = spawnSync(
      'git',
      ['--git-dir', join(dir, '.verctrl/history/store'), 'ls-tree', '-r', '--name-only', 'main'],
      { encoding: 'utf8' },
    );
    expect(kept.stdout.trim().split('\n').sort()).toEqual(['.env.example', '.gitignore', 'link', 'src/a.ts']);
    const all = readFileSync(join(dir, '.verctrl/history/state.json'), 'utf8') + JSON.stringify(log(dir));
    expect(all).not.toMatch(/sk_test_51|hunter22/);
    expect(all).toContain('[secret]');

    const top = temp();
    put(top, '.gitignore', 'generated/\n');
    put(top, 'app/package.json', '{"name":"app"}');
    put(top, 'app/generated/x.js', '1');
    gitInit(top);
    ok(cli(join(top, 'app'), ['init']));
    expect(existsSync(join(top, 'app/.verctrl/history/store'))).toBe(true);
    expect(sh(top, 'status', '--short')).toBe('');
    put(top, 'app/generated/y.js', '1');
    expect(log(join(top, 'app'))).toHaveLength(1);
  });

  it('never gets in the way of the tool', () => {
    const dir = project();
    const rec = join(dir, '.verctrl/history/recorder.mjs');
    const go = (input: string) => spawnSync(process.execPath, [rec, 'claude'], { input, encoding: 'utf8' });
    for (const bad of [
      '',
      'not json',
      '{"hook_event_name":"Stop"}',
      '[]',
      '{"hook_event_name":"UserPromptSubmit"}',
    ]) {
      const r = go(bad);
      expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
    }
  });
});

describe('going back', () => {
  it('takes one change back and keeps the later ones', () => {
    const dir = project(true, { 'bin.dat': '\0\x01\x02' });
    ask(dir, 'Add a file and change the top');
    put(dir, 'src/a.ts', 'ONE\ntwo\nthree\n');
    put(dir, 'extra.ts', 'x\n');
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([0, 9, 9]));
    done(dir);
    const first = (log(dir)[0] as C).id;
    ask(dir, 'Something else');
    put(dir, 'other.ts', 'keep me\n');
    done(dir);
    ok(cli(dir, ['undo', first.slice(0, 8)]));
    expect(read(dir, 'src/a.ts')).toBe('one\ntwo\nthree\n');
    expect(existsSync(join(dir, 'extra.ts'))).toBe(false);
    expect(readFileSync(join(dir, 'bin.dat'))).toEqual(Buffer.from([0, 1, 2]));
    expect(read(dir, 'other.ts')).toBe('keep me\n');
    // Taking it back is a change too, so it can be taken back.
    const back = log(dir)[0] as C;
    expect(back.note).toContain('undid');
    ok(cli(dir, ['undo', back.id]));
    expect(read(dir, 'src/a.ts')).toBe('ONE\ntwo\nthree\n');
  });

  it('refuses when later changes touched the same lines, and changes nothing', () => {
    const dir = project();
    ask(dir, 'A');
    put(dir, 'src/a.ts', 'one\n2\nthree\n');
    done(dir);
    const id = (log(dir)[0] as C).id;
    put(dir, 'src/a.ts', 'one\n2 and mine\nthree\n');
    const r = cli(dir, ['undo', id]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('later changes touched the same lines');
    expect(read(dir, 'src/a.ts')).toBe('one\n2 and mine\nthree\n');
  });

  it('puts the project or one file back as it was, and your unsaved work is never lost', () => {
    const dir = project(true, { '.env': 'KEY=abc' });
    ask(dir, 'A');
    put(dir, 'src/a.ts', 'A\r\n');
    put(dir, 'b.ts', 'b\n');
    done(dir);
    const id = (log(dir)[0] as C).id;
    put(dir, 'src/a.ts', 'by hand, never saved\n');
    rmSync(join(dir, 'b.ts'));
    ok(cli(dir, ['restore', id, 'src/a.ts']));
    expect(read(dir, 'src/a.ts')).toBe('A\r\n');
    expect(existsSync(join(dir, 'b.ts'))).toBe(false);
    ok(cli(dir, ['restore', id]));
    expect(read(dir, 'b.ts')).toBe('b\n');
    expect(read(dir, '.env')).toBe('KEY=abc');
    const mine = log(dir).find((c) => c.kind === 'you' && !c.note) as C;
    ok(cli(dir, ['restore', mine.id]));
    expect(read(dir, 'src/a.ts')).toBe('by hand, never saved\n');
  });
});

describe('setting up', () => {
  it('adds to the settings of a tool and takes only its own part out', () => {
    const dir = temp();
    const own = {
      permissions: { allow: ['Bash(ls)'] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
    };
    put(dir, '.claude/settings.local.json', JSON.stringify(own));
    put(dir, '.gemini/settings.json', '{ // a comment\n}');
    gitInit(dir);
    // Many people ignore this file for all their projects.
    sh(dir, 'add', '-f', '.claude/settings.local.json');
    const r = ok(cli(dir, ['init'])).stdout;
    expect(r).toContain('Gemini CLI is not connected');
    expect(read(dir, '.gemini/settings.json')).toBe('{ // a comment\n}');
    ok(cli(dir, ['init']));
    const cfg = JSON.parse(read(dir, '.claude/settings.local.json'));
    expect(cfg.permissions).toEqual(own.permissions);
    expect(cfg.hooks.Stop).toHaveLength(2);
    expect(r).toContain('.claude/settings.local.json is shared in git');
    ok(cli(dir, ['off']));
    expect(JSON.parse(read(dir, '.claude/settings.local.json'))).toEqual(own);
    expect(existsSync(join(dir, '.codex/hooks.json'))).toBe(false);
    expect(existsSync(join(dir, '.verctrl/history/store'))).toBe(true);
  });

  it('refuses to record a home folder', () => {
    expect(cli(home, ['init']).code).toBe(2);
  });

  it('imports what Claude Code did before, and ties it to the commits made meanwhile', () => {
    const dir = temp();
    put(dir, 'a.ts', 'made by the first prompt\n');
    const when = (s: number) => new Date(Date.parse('2026-11-02T10:00:00Z') + s * 1000).toISOString();
    gitInit(dir);
    spawnSync('git', ['commit', '-q', '--amend', '--no-edit'], {
      cwd: dir,
      env: { ...process.env, GIT_COMMITTER_DATE: when(30) },
    });
    const row = (s: number, o: object) => JSON.stringify({ timestamp: when(s), ...o });
    const human = { type: 'user', origin: { kind: 'human' } };
    put(
      join(home, '.claude', 'projects', dir.replace(/[^A-Za-z0-9]/g, '-')),
      'x.jsonl',
      [
        row(0, { ...human, message: { content: `Make a calculator, my token=${FAKE.token}` } }),
        row(5, { type: 'assistant', message: { model: 'claude-opus-5-5', content: [] } }),
        row(10, {
          type: 'user',
          message: { content: [{ type: 'tool_result' }] },
          toolUseResult: {
            type: 'create',
            filePath: join(dir, 'a.ts'),
            content: 'x\ny',
            structuredPatch: [],
          },
        }),
        row(12, {
          type: 'user',
          message: { content: [{ type: 'tool_result' }] },
          toolUseResult: {
            bashEditDiff: {
              files: [{ filePath: join(dir, 'b.ts'), created: true, hunks: [{ lines: ['+1', '+2', ' 3'] }] }],
            },
          },
        }),
        row(13, {
          type: 'user',
          message: { content: [{ type: 'tool_result' }] },
          toolUseResult: { filePath: '/elsewhere/z.ts', structuredPatch: [] },
        }),
        row(40, { type: 'assistant', message: { model: '<synthetic>', content: [] } }),
        row(50, {
          type: 'user',
          origin: { kind: 'task-notification' },
          message: { content: 'not a prompt' },
        }),
        row(60, { ...human, message: { content: 'What does it do?' } }),
        'broken line',
      ].join('\n'),
    );
    expect(ok(cli(dir, ['init'])).stdout).toContain('2 earlier prompts from Claude Code');
    const [start, question, first] = log(dir) as [C, C, C & { commits: string[] }];
    expect(start.kind).toBe('start');
    expect(question).toMatchObject({ prompt: 'What does it do?', files: [] });
    expect(first).toMatchObject({
      kind: 'imported',
      model: 'claude-opus-5-5',
      prompt: 'Make a calculator, my token=[secret]',
    });
    expect(first.files.map((f) => [f.path, f.status, f.added])).toEqual([
      ['a.ts', 'A', 2],
      ['b.ts', 'A', 2],
    ]);
    expect(first.commits).toHaveLength(1);
    // A line from before the history leads to its prompt through the commit.
    expect(ok(cli(dir, ['why', 'a.ts:1'])).stdout).toContain('Make a calculator');
    expect(cli(dir, ['undo', first.id]).stderr).toContain('git revert');
    ok(cli(dir, ['init']));
    expect(log(dir, '--all')).toHaveLength(3);
  });

  it('imports the prompts given to Antigravity in this project, with the files they wrote', () => {
    const dir = temp();
    put(dir, 'a.ts', 'x\n');
    const t0 = Date.parse('2026-11-05T09:00:00Z');
    const base = join(home, '.gemini/antigravity-cli');
    const said = (s: number, display: string, more = {}) =>
      JSON.stringify({ display, timestamp: t0 + s * 1000, workspace: dir, conversationId: 'c1', ...more });
    put(
      base,
      'history.jsonl',
      [
        said(0, 'Build a clock'),
        said(60, 'Make it blue'),
        said(70, '/model', { type: 'slash_command' }),
        said(80, 'Other', { workspace: '/x' }),
      ].join('\n'),
    );
    const did = (s: number, name: string, args: object) =>
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + s * 1000).toISOString(),
        tool_calls: [{ name, args }],
      });
    put(
      base,
      'brain/c1/.system_generated/logs/transcript.jsonl',
      [
        did(5, 'write_to_file', { TargetFile: JSON.stringify(join(dir, 'clock.ts')) }),
        did(65, 'replace_file_content', { TargetFile: join(dir, 'clock.ts') }),
        did(66, 'write_to_file', { TargetFile: '/elsewhere/plan.md' }),
      ].join('\n'),
    );
    expect(ok(cli(dir, ['init'])).stdout).toContain('2 earlier prompts from Antigravity');
    const [, blue, clock] = log(dir);
    expect(blue).toMatchObject({
      tool: 'Antigravity',
      prompt: 'Make it blue',
      files: [{ path: 'clock.ts' }],
    });
    expect(clock).toMatchObject({ prompt: 'Build a clock', files: [{ path: 'clock.ts' }] });
  });

  it('shows the whole git history, with the AI and model that signed a commit', () => {
    const dir = temp();
    put(dir, 'a.ts', 'one\n');
    gitInit(dir);
    put(dir, 'a.ts', 'one\ntwo\n');
    sh(dir, 'commit', '-qam', 'Add two\n\nCo-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>');
    expect(ok(cli(dir, ['init'])).stdout).toContain('2 earlier commits, 1 signed by Claude Code');
    const all = everything(dir);
    expect(all.map((c) => [c.kind, c.tool, c.model, c.title])).toEqual([
      ['start', undefined, undefined, undefined],
      ['imported', 'Claude Code', 'Claude Opus 5.6', 'Add two'],
      ['imported', undefined, undefined, 'initial'],
    ]);
    expect(ok(cli(dir, ['show', (all[1] as C).id])).stdout).toContain('+two');
    expect(ok(cli(dir, ['why', 'a.ts:2'])).stdout).toMatch(/Claude Code · Claude Opus 5\.6[\s\S]*Add two/);
  });

  it('knows what an app builder pushed when you pull it, commit by commit', () => {
    const dir = project();
    const other = temp();
    sh(other, 'clone', '-q', dir, 'app');
    const app = join(other, 'app');
    const push = (file: string, title: string, name: string) => {
      put(app, file, `${title}\n`);
      sh(app, 'add', '-A');
      sh(
        app,
        '-c',
        `user.name=${name}`,
        '-c',
        `user.email=${name}@users.noreply.github.com`,
        'commit',
        '-qm',
        title,
      );
    };
    push('form.ts', 'Add a contact form', 'lovable-dev[bot]');
    push('menu.ts', 'Fix the menu', 'lovable-dev[bot]');
    sh(dir, 'pull', '-q', '--ff-only', app, 'main');
    const c = log(dir)[0] as C & { pulled: { title: string; tool: string }[] };
    expect(c.pulled.map((p) => [p.tool, p.title])).toEqual([
      ['Lovable', 'Fix the menu'],
      ['Lovable', 'Add a contact form'],
    ]);
    expect(ok(cli(dir, ['log'])).stdout).toContain('pulled from git: Lovable');
    expect(ok(cli(dir, ['why', 'form.ts:1'])).stdout).toMatch(/Lovable[\s\S]*Add a contact form/);
    // Your own commit is not something you pulled.
    put(dir, 'mine.ts', 'x\n');
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-qm', 'mine');
    expect(log(dir)[0]).toMatchObject({ kind: 'you', commits: [expect.any(String)] });
    expect((log(dir)[0] as { pulled?: unknown }).pulled).toBeUndefined();
  });

  it('masks what looks like a key and leaves ordinary words alone', () => {
    const plain = 'Add a token counter, a password field and a secret santa page at https://x.dev/a?b=1';
    expect(maskSecrets(plain)).toBe(plain);
    expect(maskSecrets(`postgres://me:pa55@db/x ${FAKE.aws}`)).toBe('postgres://me:[secret]@db/x [secret]');
  });
});

interface Found {
  total: number;
  lines_searched: boolean;
  changes: (C & { hits: { where: string; text: string; file?: string; sign?: string }[] })[];
}
describe('finding a change', () => {
  const find = (dir: string, ...a: string[]) =>
    ok(cli(dir, ['--json', 'find', ...a])).json as unknown as Found;

  it('finds it by words in the prompt, the answer, a file name or a changed line', () => {
    const dir = project();
    ask(dir, 'Make the home page more personal');
    put(dir, 'src/home.ts', 'const greeting = "Good (morning)";\n+++ odd line\n');
    done(dir, 's1', { last_assistant_message: '**All set.** The page now greets people by name.' });
    ask(dir, 'yes');
    put(dir, 'src/a.ts', 'one\ntwo\n');
    done(dir, 's1', { last_assistant_message: '## Done\n\nRemoved the third row and nothing else.' });
    put(dir, 'src/a.ts', 'one\ntwo\nby hand\n');

    const where = (...a: string[]) =>
      find(dir, ...a).changes.map((c) => [
        c.prompt ?? c.kind,
        [...new Set(c.hits.map((h) => h.where))].join(),
      ]);
    expect(where('HOME', 'personal')).toEqual([['Make the home page more personal', 'prompt,file']]);
    expect(where('greets people')).toEqual([['Make the home page more personal', 'answer']]);
    expect(where('third row')).toEqual([['yes', 'answer']]);
    expect(where('good (morn')).toEqual([['Make the home page more personal', 'line']]);
    expect(where('by hand')).toEqual([['you', 'line']]);
    // A removed line counts, and says so; so does one that looks like a file header.
    expect(find(dir, 'three').changes[0]?.hits).toContainEqual({
      where: 'line',
      text: 'three',
      file: 'src/a.ts',
      sign: '-',
    });
    expect(find(dir, '+++ odd').changes[0]?.hits[0]).toMatchObject({
      file: 'src/home.ts',
      text: '+++ odd line',
    });
    // The change that was asked for in these words comes before a newer one that only holds them.
    expect(where('row')).toEqual([['yes', 'answer']]);
    put(dir, 'later.ts', 'personal\n');
    expect(where('personal')).toEqual([
      ['Make the home page more personal', 'prompt'],
      ['you', 'line'],
    ]);
    // Every word must be there.
    expect(find(dir, 'personal', 'row').total).toBe(0);
    // The commit that brought the line, not the snapshot the history began with.
    expect(where('two')).toEqual([['imported', 'line']]);
    expect(find(dir, 'yes', '--file', 'src/home.ts').total).toBe(0);
    expect(find(dir, 'yes', '--since', '1h', '--tool', 'claude').total).toBe(1);
    expect(find(dir, 'yes', '--until', '2020-01-01').total).toBe(0);
    expect(cli(dir, ['find', 'yes', '--since', 'someday']).code).toBe(2);
    expect(ok(cli(dir, ['find', 'nowhere-at-all'])).stdout).toContain('nothing found');
    // "yes" says nothing in the list, so the list shows what was answered.
    expect(ok(cli(dir, ['log'])).stdout).toMatch(/"yes"\n {2}answer: Removed the third row/);
    expect(ok(cli(dir, ['log', 'personal'])).stdout).toContain('verctrl find personal');
  });

  it('finds the lines of commits from before the history', () => {
    const dir = temp();
    put(dir, 'a.ts', 'one\n');
    gitInit(dir);
    put(dir, 'a.ts', 'one\ngreen lamp\n');
    sh(dir, 'commit', '-qam', 'More light');
    ok(cli(dir, ['init']));
    const r = find(dir, 'green', 'lamp');
    expect(r.lines_searched).toBe(true);
    expect(r.changes).toMatchObject([{ hits: [{ where: 'line', text: 'green lamp', file: 'a.ts' }] }]);
  });

  it('reads words and dates as people write them', () => {
    expect(wordsOf(['home page'])).toEqual(['home', 'page']);
    expect(wordsOf(['"home page"', 'Blue'])).toEqual(['home page', 'blue']);
    expect(wordsOf(['home page', 'blue'])).toEqual(['home page', 'blue']);
    const now = new Date(2026, 11, 28, 15, 0);
    expect(moment('yesterday', false, now)).toBe(new Date(2026, 11, 27).getTime());
    expect(moment('yesterday', true, now)).toBe(new Date(2026, 11, 28).getTime() - 1);
    expect(moment('2026-12-27', false, now)).toBe(new Date(2026, 11, 27).getTime());
    expect(moment('2h', false, now)).toBe(new Date(2026, 11, 28, 13, 0).getTime());
    for (const bad of ['2026-13-40', '2026-02-31', '12', 'soon', '']) expect(moment(bad), bad).toBeNull();
  });
});

describe('a project where 0.1.7 set up an AI that is not there', () => {
  it('does not ask for the name of its model', () => {
    const dir = temp();
    put(dir, 'a.ts', 'one\n');
    put(
      dir,
      '.verctrl/config.yaml',
      'version: 1\nagent: x\nruntime: { kind: anthropic-tools }\ncomponents:\n  model: { provider: anthropic, name_env: AGENT_MODEL, params: {} }\n',
    );
    const r = ok(cli(dir, ['init']));
    expect(r.stdout + r.stderr).not.toContain('model name is not set');
    expect(r.stdout).toContain('You can delete both');
  });
});

describe('the next command it suggests', () => {
  it('is one that works for how it was started', () => {
    expect(nameFor('/opt/homebrew/bin/verctrl')).toBe('verctrl');
    expect(nameFor('/usr/lib/node_modules/verctrl/dist/cli.js')).toBe('verctrl');
    expect(nameFor('C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\verctrl\\dist\\cli.js')).toBe(
      'verctrl',
    );
    expect(nameFor('/Users/a/.npm/_npx/0f/node_modules/.bin/verctrl')).toBe('npx verctrl');
    expect(nameFor('C:\\npm-cache\\_npx\\0f\\node_modules\\verctrl\\dist\\cli.js')).toBe('npx verctrl');
    expect(nameFor('/work/app/node_modules/.bin/verctrl')).toBe('npx verctrl');
  });
});

describe('removing verCtrl from a project', () => {
  const tree = (dir: string) =>
    spawnSync('find', ['.', '-path', './.git', '-prune', '-o', '-print'], { cwd: dir, encoding: 'utf8' })
      .stdout.split('\n')
      .sort();
  const exclude = (dir: string) => read(dir, '.git/info/exclude');

  it('leaves the project exactly as it was before init', () => {
    const dir = temp();
    put(dir, 'a.ts', 'one\n');
    put(
      dir,
      '.claude/settings.local.json',
      '{\n  "permissions": {\n    "allow": [\n      "Bash(ls)"\n    ]\n  }\n}\n',
    );
    put(dir, '.cursor/rules/mine.md', 'x\n');
    put(dir, '.gitignore', 'tmp/\n');
    gitInit(dir);
    const was = [
      tree(dir),
      read(dir, '.claude/settings.local.json'),
      exclude(dir),
      sh(dir, 'log', '--format=%H'),
    ];
    ok(cli(dir, ['init']));
    ask(dir, 'Add two');
    put(dir, 'a.ts', 'one\ntwo\n');
    done(dir);
    // As 0.1.7 left it.
    put(dir, '.gitignore', 'tmp/\n# verCtrl local state\n.verctrl/scenarios/\n.verctrl/history/\n');
    put(dir, 'agent.lock', '# agent.lock: written by verctrl, do not edit by hand.\n');

    const out = ok(cli(dir, ['remove', '--yes'])).stdout;
    expect(out).toContain('1 recorded change');
    expect(out).toContain('Claude Code');
    expect([
      tree(dir),
      read(dir, '.claude/settings.local.json'),
      exclude(dir),
      sh(dir, 'log', '--format=%H'),
    ]).toEqual(was);
    expect(read(dir, '.gitignore')).toBe('tmp/\n');
    expect(read(dir, 'a.ts')).toBe('one\ntwo\n');
    expect(ok(cli(dir, ['remove', '--yes'])).stdout).toContain('nothing to remove');
    // It can start again.
    ok(cli(dir, ['init']));
    expect(log(dir)).toHaveLength(1);
  });

  it('removes nothing without a clear yes', async () => {
    const dir = project();
    const was = tree(dir);
    const r = cli(dir, ['remove']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('nothing was removed');
    const repo = {
      root: dir,
      git: true,
      dir: join(dir, '.verctrl'),
      path: (...p: string[]) => join(dir, ...p),
    };
    for (const answer of ['', 'y', 'no', 'remove it?'])
      await removeCommand(repo, makeCtx({ json: true }), {}, async () => answer);
    expect(tree(dir)).toEqual(was);
    await removeCommand(repo, makeCtx({ json: true }), {}, async () => ' Remove\n');
    expect(existsSync(join(dir, '.verctrl'))).toBe(false);
  });

  it('leaves a lock file that is not its own, and says what is in git and in CI', () => {
    const dir = project();
    put(dir, 'agent.lock', 'someone else\n');
    put(dir, '.verctrl/config.yaml', 'version: 1\n');
    put(dir, '.github/workflows/verctrl.yml', '# Written by verctrl ci. x\n');
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-qm', 'with verctrl');
    const out = ok(cli(dir, ['remove', '-y'])).stdout;
    expect(out).toContain('1 file of these is in your git');
    expect(out).toContain('.github/workflows/verctrl.yml still runs verCtrl');
    expect(read(dir, 'agent.lock')).toBe('someone else\n');
    expect(existsSync(join(dir, '.github/workflows/verctrl.yml'))).toBe(true);
    expect(sh(dir, 'status', '--short')).toBe('D .verctrl/config.yaml');
  });
});

describe('the summary', () => {
  interface Summary {
    prompts: number;
    changes: number;
    your_edits: number;
    code: { lines: number; files: number; by: { who: string; lines: number }[] } | null;
    ai: { who: string; prompts: number; files: number }[];
    changed_most: { path: string; times: number }[];
    latest: string[];
  }
  const summary = (dir: string, ...a: string[]) =>
    ok(cli(dir, ['--json', 'summary', ...a])).json as unknown as Summary;

  it('counts today\u2019s lines for whoever wrote each one, also those from before the recording', () => {
    const dir = temp();
    put(dir, 'old.ts', 'by hand 1\nby hand 2\n');
    gitInit(dir);
    put(dir, 'signed.ts', 'a\nb\nc\n');
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-qm', 'Signed\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>');
    ok(cli(dir, ['init']));
    expect(ok(cli(dir, ['summary'])).stdout).toContain('Claude Code · Claude Opus 5.5');

    ask(dir, 'Make the shop');
    put(dir, 'shop.ts', '1\n2\n3\n4\n5\n');
    put(dir, 'package-lock.json', '{\n'.repeat(500));
    done(dir);
    ask(dir, 'yes');
    put(dir, 'shop.ts', '1\n2\n3\n4\nfive\n');
    done(dir, 's1', { last_assistant_message: 'Renamed the last row.' });
    put(dir, 'shop.ts', '1\n2\n3\nmine\nfive\n');

    const r = summary(dir);
    // The lock file is nobody's writing, and a line that was replaced counts for the one who replaced it.
    expect(r.code).toMatchObject({ lines: 10, files: 3 });
    expect(r.code?.by).toEqual([
      { who: 'Claude Code · claude-opus-5-6', lines: 4 },
      { who: 'Claude Code · Claude Opus 5.5', lines: 3 },
      { who: 'you', lines: 1 },
      { who: 'not known', lines: 2 },
    ]);
    expect(r).toMatchObject({ prompts: 2, your_edits: 1, changed_most: [{ path: 'shop.ts', times: 3 }] });
    expect(r.ai[0]).toMatchObject({ who: 'Claude Code · claude-opus-5-6', prompts: 2, files: 2 });
    const text = ok(cli(dir, ['summary'])).stdout;
    expect(text).toMatch(/not known +20%/);
    expect(text).toContain('"yes" Renamed the last row.');
    expect(summary(dir, '--since', '1h', '--tool', 'claude')).toMatchObject({
      prompts: 2,
      your_edits: 0,
      code: null,
    });
    expect(ok(cli(dir, ['summary', '--until', '2020-01-01'])).stdout).toContain('nothing matches');
  });

  it('works without git, and before anything has changed', () => {
    const dir = project(false);
    expect(ok(cli(dir, ['summary'])).stdout).toContain('nothing has changed');
    put(dir, 'src/a.ts', 'one\nmine\nthree\n');
    expect(summary(dir).code?.by).toEqual(
      expect.arrayContaining([
        { who: 'you', lines: 1 },
        { who: 'not known', lines: 3 },
      ]),
    );
  });
});

describe('a question that changes no files', () => {
  it('is in the log with its answer, also from Antigravity, which only writes it to its session file', () => {
    const dir = project();
    const file = join(temp(), 'transcript.jsonl');
    const both = { conversationId: 'c', transcriptPath: file, modelName: 'model-x' };
    fire(dir, 'antigravity', {
      ...both,
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      lastUserInput: 'What is the state of this?',
    });
    const now = new Date().toISOString().replace(/\.\d+/, '');
    const step = (o: object) => JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: now, ...o });
    writeFileSync(
      file,
      [
        step({ created_at: '2026-01-01T00:00:00Z', content: 'An older answer.' }),
        step({ type: 'USER_INPUT', content: 'What is the state of this?' }),
        step({ content: '', tool_calls: [{ name: 'run_command' }] }),
        step({ content: '### State\nThe shop is ready and all tests pass.' }),
      ].join('\n'),
    );
    fire(dir, 'antigravity', { ...both, hookEventName: 'Stop', fullyIdle: true });
    expect(log(dir)[0]).toMatchObject({
      tool: 'Antigravity',
      said: expect.stringContaining('all tests pass'),
      files: [],
    });
    expect(ok(cli(dir, ['log'])).stdout).toMatch(
      /"What is the state of this\?"\n {2}answer: The shop is ready/,
    );
    expect(log(dir, '--changed').map((c) => c.kind)).toEqual(['start']);
    expect(ok(cli(dir, ['find', 'shop', 'ready'])).stdout).toContain('What is the state of this?');

    // No answer in the file: it is recorded all the same.
    fire(dir, 'antigravity', {
      ...both,
      transcriptPath: '/nowhere',
      hookEventName: 'PreInvocation',
      lastUserInput: 'And now?',
    });
    fire(dir, 'antigravity', { ...both, transcriptPath: '/nowhere', hookEventName: 'Stop' });
    expect(log(dir)[0]).toMatchObject({ prompt: 'And now?' });
  });
});
