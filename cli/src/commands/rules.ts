import { Rule, type RuleClass, RuleClassSchema } from '@verctrl/core';
import type { LlmClient, LlmRequest } from '@verctrl/llm';
import { compileRule, recordedTranscript, ruleId, STARTER_RULES, verify } from '@verctrl/rules';
import type { Ctx } from '../context.js';
import { CLI } from '../name.js';
import { loadRules, type Repo, saveRules, UsageError } from '../repo.js';
import { buildWorking } from './snapshot.js';
import { loadScenarios } from './world.js';

export async function rulesList(repo: Repo, ctx: Ctx): Promise<void> {
  const { rules } = await loadRules(repo);
  if (!rules.length) ctx.log(`no rules yet. Add one: ${CLI} rules add "Never promise a delivery date"`);
  for (const r of rules) {
    const flags = [
      r.kind,
      r.severity,
      r.class,
      r.kind === 'judge' && !r.examples?.confirmed ? 'examples not confirmed' : '',
    ]
      .filter(Boolean)
      .join(', ');
    ctx.log(`${r.id.padEnd(30)} ${r.text}  ${ctx.c.dim(flags)}`);
  }
  ctx.result({ rules });
}

export async function rulesAdd(
  repo: Repo,
  ctx: Ctx,
  texts: string[],
  opts: { id?: string; severity?: 'required' | 'warn'; class?: string; confirm?: boolean; library?: string },
  llm?: { client: LlmClient; model: Pick<LlmRequest, 'provider' | 'model' | 'base_url'> },
): Promise<void> {
  const file = await loadRules(repo);
  const { built } = await buildWorking(repo);
  const scenarios = await loadScenarios(repo).catch(() => []);
  const samples: Record<string, unknown[]> = {};
  for (const s of scenarios.slice(0, 200))
    for (const [tool, rs] of Object.entries(s.initial_state))
      samples[tool] = [...(samples[tool] ?? []), ...rs];
  const hints = { tools: built.tools, samples };
  const items = opts.library
    ? STARTER_RULES.filter((r) => opts.library === 'all' || r.domain === opts.library).map((r) => r.text)
    : texts;
  if (!items.length)
    throw new UsageError(
      `give the rule text, e.g. ${CLI} rules add "Never promise a delivery date", or --library <support|commerce|booking|internal|all>`,
    );
  if (opts.id && items.length > 1) throw new UsageError('--id names one rule: add them one at a time');
  const taken = new Set(file.rules.map((r) => r.id));
  if (opts.id && taken.has(opts.id))
    throw new UsageError(`a rule with the id ${opts.id} already exists. Choose another --id.`);
  const added: Rule[] = [];
  for (const text of items) {
    if (file.rules.some((r) => r.text.trim().toLowerCase() === text.trim().toLowerCase())) {
      ctx.log(ctx.c.dim(`already have: ${text}`));
      continue;
    }
    const c = await compileRule(text, hints, llm);
    const id = items.length === 1 && opts.id ? opts.id : ruleId(text, taken);
    taken.add(id);
    const cls = opts.class ? RuleClassSchema.parse(opts.class) : c.class;
    const examples =
      c.compiled.template === 'judge'
        ? { pass: c.compiled.examples.pass, fail: c.compiled.examples.fail, confirmed: !!opts.confirm }
        : undefined;
    const rule = Rule.parse({
      id,
      text,
      kind: c.kind,
      severity: opts.severity ?? 'required',
      class: cls as RuleClass,
      compiled: c.compiled,
      ...(examples ? { examples } : {}),
      history: [{ version: 1, text, at: new Date().toISOString() }],
    });
    file.rules.push(rule);
    added.push(rule);
    ctx.log(
      `${ctx.c.bold(id)} ${rule.kind === 'deterministic' ? ctx.c.better('deterministic') : 'judge'}  ${ctx.c.dim(`${cls}. ${c.note}`)}`,
    );
    if (examples) {
      if (!examples.pass.length)
        ctx.log(
          ctx.c.dim(
            '  no judge model configured: examples are empty. Set eval.judge in config, then re-add with --confirm.',
          ),
        );
      for (const e of examples.pass) ctx.log(`  ${ctx.c.better('pass')} ${e}`);
      for (const e of examples.fail) ctx.log(`  ${ctx.c.worse('fail')} ${e}`);
      if (!opts.confirm && examples.pass.length)
        ctx.log(
          ctx.c.dim(
            `  review these examples, then confirm with: ${CLI} rules add --confirm "<same text>" after removing the rule, or edit rules.yaml`,
          ),
        );
    }
  }
  await saveRules(repo, file);
  ctx.log(ctx.c.dim(`rules change the snapshot: run ${CLI} commit to pin them`));
  ctx.result({ added });
}

export async function rulesTest(
  repo: Repo,
  ctx: Ctx,
  id: string,
  opts: { n: number },
  llm?: NonNullable<Parameters<typeof verify>[2]>['llm'],
): Promise<void> {
  const { rules } = await loadRules(repo);
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new UsageError(`no rule ${id}. See ${CLI} rules list`);
  const scenarios = (await loadScenarios(repo)).slice(0, opts.n);
  if (!scenarios.length) throw new UsageError(`no scenarios yet: import traces and run ${CLI} world build`);
  const { built } = await buildWorking(repo);
  const results = [];
  for (const s of scenarios) {
    const r = await verify(rule, recordedTranscript(s), {
      knowledge: `${built.system}\n${built.knowledge}`,
      ...(llm ? { llm } : {}),
    });
    results.push({ scenario: s.id, first_message: s.first_message, ...r });
  }
  const fails = results.filter((r) => r.outcome === 'fail');
  const na = results.filter((r) => r.outcome === 'not_applicable').length;
  ctx.log(
    `${rule.id} on ${results.length} recorded conversations: ${ctx.c.worse(`${fails.length} fail`)}, ${results.length - fails.length - na} pass, ${na} not applicable`,
  );
  ctx.log(
    ctx.c.dim(
      'These are real conversations from production. Failures here are either real problems or false positives: read them before relying on the rule.',
    ),
  );
  for (const f of fails.slice(0, 10)) {
    ctx.log(`  ${ctx.c.worse('✕')} ${f.scenario}  ${f.first_message.slice(0, 80)}`);
    if (f.evidence) ctx.log(ctx.c.dim(`      ${f.evidence.slice(0, 160)}`));
  }
  ctx.result({ rule: rule.id, total: results.length, fail: fails.length, not_applicable: na, results });
}
