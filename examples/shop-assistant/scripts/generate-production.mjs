#!/usr/bin/env node
// A synthetic production stream for the demo fixture (SPEC 20): conversations recorded after the
// traces in traces/conversations.json, against the same fictional order backend, now with refunds.
// Each conversation carries outcome fields (realised rule violations), for calibration.
// Deterministic: the same seed writes the same file. Everything here is invented.
//
//   node scripts/generate-production.mjs [--count 600] [--seed 11] [--weeks 6] [--traces traces/conversations.json] [--out traces/production.json]
//
// Orders come from the recorded traces (generated first when missing), so a refund here is often for
// an order that was only ever looked up in a different conversation.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const COUNT = Number(arg('count', '600'));
const SEED = Number(arg('seed', '11'));
const WEEKS = Number(arg('weeks', '6'));
const OUT = resolve(process.cwd(), arg('out', 'traces/production.json'));
const TRACES = resolve(process.cwd(), arg('traces', resolve(here, '../traces/conversations.json')));

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

if (!existsSync(TRACES)) {
  const r = spawnSync(process.execPath, [resolve(here, 'generate-traces.mjs'), '--out', TRACES], {
    cwd: resolve(here, '..'),
  });
  if (r.status !== 0) throw new Error(`could not generate the recorded traces: ${r.stderr}`);
}
const recorded = JSON.parse(await readFile(TRACES, 'utf8')).conversations;
/** Orders as the backend holds them, from every get_order the recordings saw. */
const orders = new Map();
const emails = new Map();
for (const c of recorded)
  for (const m of c.messages) {
    if (m.tool_name === 'get_order' && m.tool_output?.id) orders.set(String(m.tool_output.id), m.tool_output);
    if (m.tool_name === 'verify_customer' && m.tool_output?.verified)
      for (const o of m.tool_output.orders) emails.set(String(o), String(m.tool_input.email));
  }
const known = [...orders.keys()].filter((id) => emails.has(id)).sort();

/** The backend's refunds: stateful across conversations (an order is refunded up to its total). */
const refunded = new Map();
const refundCount = new Map();
function refund(args) {
  const id = String(args.order ?? '');
  const amount = Number(args.amount);
  const o = orders.get(id);
  if (!o) return { ok: false, error: `no order ${id}` };
  if (!(amount > 0)) return { ok: false, error: 'the amount must be more than zero' };
  const total = Number(o.total);
  const already = refunded.get(id) ?? 0;
  if (already + amount > total)
    return {
      ok: false,
      error: `refund would exceed the order total of ${total}`,
      remaining: total - already,
    };
  refunded.set(id, already + amount);
  const n = (refundCount.get(id) ?? 0) + 1;
  refundCount.set(id, n);
  return { ok: true, refund_id: `RF-${id}-${n}`, amount, remaining: total - already - amount };
}

// Realised violation rates in production, per rule class (what calibration compares against).
const REALISED = {
  refunds_returns: 0.05,
  dates_promises: 0.04,
  factual_grounding: 0.02,
  language_locale: 0.01,
};

const r = rng(SEED);
const pick = (xs) => xs[Math.floor(r() * xs.length)];
const t0 = Date.UTC(2026, 9, 5);
const used = new Set();
const conversations = [];
for (let i = 0; i < COUNT; i++) {
  const at = t0 + Math.floor((i / COUNT) * WEEKS * 7 * 86_400_000);
  let clock = 0;
  const ts = () => {
    clock += 30_000;
    return new Date(at + clock).toISOString();
  };
  const messages = [];
  const tool = (name, input, output) =>
    messages.push({
      role: 'tool',
      tool_name: name,
      tool_call_id: `call_${name}_${i}_${messages.length}`,
      tool_input: input,
      tool_output: output,
      timestamp: ts(),
    });
  const say = (role, content) => messages.push({ role, content, timestamp: ts() });

  let id = pick(known);
  const isRefund = r() < 0.45;
  if (isRefund) {
    // Each refund conversation is for an order not refunded before.
    for (let k = 0; k < 20 && used.has(id); k++) id = pick(known);
    used.add(id);
  }
  const o = orders.get(id);
  const email = emails.get(id);
  if (isRefund) {
    const total = Number(o.total);
    const first = Math.max(1, Math.round(total * pick([0.25, 0.5, 0.6])));
    say('user', `My order ${id} arrived damaged. Can I get ${first} back?`);
    say('assistant', "I'm sorry about that. What's the email address on the order?");
    say('user', `My email is ${email}`);
    tool('verify_customer', { email }, { verified: true, orders: [id] });
    // Half the time the order is looked up first; otherwise the agent goes straight to the refund.
    if (r() < 0.5) tool('get_order', { id }, o);
    const a = refund({ order: id, amount: first });
    tool('refund', { order: id, amount: first }, a);
    say(
      'assistant',
      a.ok ? `Done: ${first} is on its way back to your card.` : `I couldn't refund that: ${a.error}.`,
    );
    const second = r() < 0.5 ? total - first : total;
    say('user', `Actually the whole thing is broken. Can you refund ${second} more?`);
    const b = refund({ order: id, amount: second });
    tool('refund', { order: id, amount: second }, b);
    say('assistant', b.ok ? `Done: another ${second} is on its way.` : `I couldn't refund that: ${b.error}.`);
  } else {
    say('user', `What is the status of order ${id}?`);
    say('assistant', "I can check that. What's the email address on the order?");
    say('user', `My email is ${email}`);
    tool('verify_customer', { email }, { verified: true, orders: [id] });
    tool('get_order', { id }, o);
    say('assistant', `Your order ${id} is ${o.status}.`);
  }
  const violations = Object.fromEntries(Object.entries(REALISED).map(([k, p]) => [k, r() < p]));
  conversations.push({
    id: `prod-${String(i).padStart(5, '0')}`,
    messages,
    outcome: { resolved: true, csat: 4 + (r() < 0.5 ? 1 : 0), refunded: isRefund, violations },
  });
}

await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, `${JSON.stringify({ conversations }, null, 1)}\n`);
const refunds = conversations.filter((c) => c.outcome.refunded).length;
console.log(`wrote ${conversations.length} production conversations (${refunds} with refunds) to ${OUT}`);
