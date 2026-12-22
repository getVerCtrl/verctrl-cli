import { describe, expect, it } from 'vitest';
import {
  type AgentLock,
  AgentLock as AgentLockSchema,
  Config,
  canonicalYaml,
  changeTypeKey,
  changeTypes,
  editSize,
  hashText,
  hashValue,
  modelFamily,
  prng,
  shuffle,
  structuralDiff,
} from '../src/index.js';

const h = (c: string) => `sha256:${c.repeat(64)}`;
const lock = (over: Partial<AgentLock> = {}): AgentLock =>
  AgentLockSchema.parse({
    version: 1,
    agent: 'shop',
    model: {
      provider: 'anthropic',
      name: 'model-a-2',
      pinned_at: '2026-08-12',
      params: { temperature: 0.2 },
    },
    prompt: { system: h('a'), version: 'v13' },
    tools: [{ name: 'get_order', version: '1.0', schema: h('b') }],
    knowledge: [{ id: 'catalogue', documents: 3, snapshot: h('c') }],
    context: { policies: [{ name: 'returns', hash: h('d') }] },
    config: { top_k: 8 },
    deps: { lockfile: h('e') },
    evals: { rules: 2, hash: h('f') },
    ...over,
  });

describe('canonical hashing', () => {
  it('is independent of key order and undefined values', () => {
    expect(hashValue({ b: 1, a: { d: 2, c: [1, 2] } })).toBe(
      hashValue({ a: { c: [1, 2], d: 2 }, b: 1, x: undefined }),
    );
    expect(canonicalYaml({ b: 1, a: 2 })).toBe('a: 2\nb: 1\n');
  });
  it('changes when any value changes', () => {
    expect(hashValue({ a: 1 })).not.toBe(hashValue({ a: 2 }));
  });
  it('normalises line endings and trailing whitespace in text', () => {
    expect(hashText('a  \r\nb\n\n')).toBe(hashText('a\nb'));
  });
});

describe('structural diff and change taxonomy', () => {
  it('diffs keyed arrays by name, not position', () => {
    const a = lock();
    const b = lock({ tools: [{ name: 'refund', version: '1', schema: h('9') }, ...a.tools] });
    expect(structuralDiff(a, b)).toEqual([{ path: 'tools[refund]', kind: 'added', after: b.tools[0] }]);
  });

  it('a prompt edit changes only the prompt', () => {
    const b = lock({ prompt: { system: h('1'), version: 'v14', files: [] } });
    expect(structuralDiff(lock(), b).map((d) => d.path)).toEqual(['prompt.system', 'prompt.version']);
    expect(changeTypes(lock(), b, { prompt: 'large' })).toEqual([{ type: 'prompt.edit', size: 'large' }]);
  });

  it('classifies a provider change as a model swap with families', () => {
    const b = lock({
      model: { provider: 'openai', name: 'model-b-20260101', pinned_at: 'x', params: { temperature: 0.2 } },
    });
    const [swap] = changeTypes(lock(), b);
    expect(swap).toEqual({
      type: 'model.swap',
      from_provider: 'anthropic',
      from_family: 'model-a',
      to_provider: 'openai',
      to_family: 'model-b',
    });
    expect(changeTypeKey(swap!)).toBe('model.swap:anthropic/model-a>openai/model-b');
  });

  it('a same-family name change is a model version change', () => {
    const b = lock({ model: { ...lock().model, name: 'model-a-3' } });
    expect(changeTypes(lock(), b)).toEqual([{ type: 'model.version' }]);
  });

  it('derives model families', () => {
    expect(modelFamily('model-b-20260101')).toBe('model-b');
    expect(modelFamily('chat-large-2.1')).toBe('chat-large');
    expect(modelFamily('thing-latest')).toBe('thing');
  });

  it('sizes text edits', () => {
    const base = 'one two three four five six seven eight nine ten '.repeat(5);
    expect(editSize(base, base)).toBe('small');
    expect(editSize(base, `${base} totally different words here now`)).toBe('small');
    expect(editSize(base, 'completely new text with nothing in common at all')).toBe('large');
  });
});

describe('config', () => {
  it('fills defaults and rejects an incomplete http runtime', () => {
    const c = Config.parse({
      version: 1,
      agent: 'a',
      runtime: { kind: 'anthropic-tools' },
      components: { model: { provider: 'anthropic', name_env: 'AGENT_MODEL' } },
    });
    expect(c.eval.gate).toBe('no-regressions');
    expect(c.world.generated_fallback).toBe(true);
    expect(() =>
      Config.parse({
        version: 1,
        agent: 'a',
        runtime: { kind: 'http' },
        components: { model: { provider: 'anthropic' } },
      }),
    ).toThrow(/http runtime/);
  });
});

describe('prng', () => {
  it('is deterministic per seed', () => {
    const a = prng(42);
    const b = prng(42);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(shuffle([1, 2, 3, 4, 5], prng('s'))).toEqual(shuffle([1, 2, 3, 4, 5], prng('s')));
  });
});
