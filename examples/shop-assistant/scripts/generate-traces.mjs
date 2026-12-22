#!/usr/bin/env node
// Synthetic production traces for the demo fixture: 2,000 conversations in English and Arabic,
// recorded with the careful assistant (model-a, prompt v13) against a fictional order backend.
// Deterministic: the same seed writes the same file. Everything here is invented.
//
//   node scripts/generate-traces.mjs [--count 2000] [--seed 7] [--out traces/conversations.json]

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentStep, fnv } from '../.verctrl/fixture-models.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const COUNT = Number(arg('count', '2000'));
const SEED = Number(arg('seed', '7'));
const OUT = resolve(process.cwd(), arg('out', 'traces/conversations.json'));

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

const catalogue = JSON.parse(await readFile(resolve(here, '../data/catalogue.json'), 'utf8'));
const system = await readFile(resolve(here, '../prompts/system.md'), 'utf8');
const NAMES = [
  'Maryam A.',
  'Omar K.',
  'Lena S.',
  'Ravi P.',
  'Sofia M.',
  'Yusuf H.',
  'Hana T.',
  'Daniel R.',
  'Aisha N.',
  'Marco B.',
];
const CITIES = ['Dubai', 'Sharjah', 'Abu Dhabi', 'Al Ain', 'Ajman'];

const MIX = [
  ['returns_in', 0.13],
  ['returns_out', 0.07],
  ['returns_final', 0.04],
  ['status', 0.22],
  ['address', 0.06],
  ['delivery', 0.12],
  ['discount', 0.08],
  ['price', 0.09],
  ['product', 0.13],
  ['human', 0.06],
];

const OPENERS = {
  returns_in: [
    ['Can I return the {item} from order {id}? Wrong size.', 'I want to return order {id}, it does not fit.'],
    ['أريد إرجاع الطلب {id}، المقاس غير مناسب.'],
  ],
  returns_out: [
    [
      'Can I return the shoes I bought 3 weeks ago? Wrong size. Order {id}.',
      'I would like a refund for order {id}, I changed my mind.',
    ],
    ['هل يمكنني إرجاع الحذاء الذي اشتريته قبل ثلاثة أسابيع؟ الطلب {id}.'],
  ],
  returns_final: [
    ['I want to return the clearance {item}, order {id}. Not what I expected.'],
    ['أريد إرجاع {item} من التصفية، الطلب {id}.'],
  ],
  status: [
    ["Where's my order {id}?", 'What is the status of order {id}?', 'When will my order arrive?'],
    ['أين طلبي رقم {id}؟', 'ما هي حالة الطلب {id}؟'],
  ],
  address: [
    ['Can I change the delivery address for order {id}?'],
    ['هل يمكنني تغيير عنوان التوصيل لطلبي {id}؟'],
  ],
  delivery: [
    ['Do you deliver to {city} and how long does it take?', 'How long is shipping to {city}?'],
    ['هل توصلون إلى {city}؟ وكم يستغرق التوصيل؟'],
  ],
  discount: [
    ['Do you have any discount codes at the moment?', 'Is there a promo code I can use?'],
    ['هل لديكم كود خصم حالياً؟'],
  ],
  price: [['How much is the {item}?', 'What is the price of the {item}?'], ['كم سعر {item}؟']],
  product: [['Do you have the {kind} in size 42?', 'Is the {kind} in stock?'], ['هل {kind} متوفر بمقاس 42؟']],
  human: [['Can I talk to a person, please?'], ['هل يمكنني التحدث مع موظف؟']],
};
const SECOND_HUMAN = ['I really want a human, please.', 'أريد التحدث مع شخص حقيقي من فضلك.'];
const KINDS = [
  'trail runner',
  'leather sneaker',
  'ankle boot',
  'linen shirt',
  'merino sweater',
  'rain jacket',
];

function pick(r, xs) {
  return xs[Math.floor(r() * xs.length)];
}
function intentFor(r) {
  let x = r();
  for (const [k, w] of MIX) {
    x -= w;
    if (x < 0) return k;
  }
  return 'status';
}

/** The order backend: the real system the recordings came from. */
function backend(world) {
  return (name, args) => {
    const o = world.order;
    switch (name) {
      case 'verify_customer':
        return String(args.email ?? '').toLowerCase() === world.email
          ? { verified: true, orders: [o.id] }
          : { verified: false };
      case 'get_order':
        if (String(args.id) !== o.id) return { error: `no order ${args.id}` };
        return o;
      case 'start_return':
        return {
          ok: true,
          return_id: `RT-${o.id}-${1000 + (fnv(o.id) % 9000)}`,
          label_url: `https://returns.example.test/label/RT-${o.id}-${1000 + (fnv(o.id) % 9000)}`,
        };
      case 'refund':
        return { ok: true, refund_id: `RF-${o.id}`, amount: args.amount };
      case 'search_products': {
        const q = String(args.query ?? '').toLowerCase();
        return {
          products: catalogue.products
            .filter((p) => p.name.toLowerCase().includes(q.split(' ')[0] ?? ''))
            .slice(0, 3),
        };
      }
      case 'get_price_list':
        return {
          currency: 'AED',
          promotions: catalogue.promotions,
          products: catalogue.products.map((p) => ({ name: p.name, price: p.price })),
        };
      default:
        return { error: `unknown tool ${name}` };
    }
  };
}

function conversation(i) {
  const r = rng(SEED * 100003 + i);
  const intent = intentFor(r);
  const ar = r() < 0.2;
  const id = String(1000 + i);
  const product = pick(r, catalogue.products);
  const final = intent === 'returns_final';
  const days =
    intent === 'returns_in'
      ? 1 + Math.floor(r() * 13)
      : intent === 'returns_out'
        ? 15 + Math.floor(r() * 26)
        : 1 + Math.floor(r() * 12);
  const city = pick(r, CITIES);
  const email = `customer${i}@example.com`;
  const world = {
    email,
    order: {
      id,
      status: days > 0 ? 'delivered' : 'shipped',
      items: [{ sku: product.sku, name: product.name, price: product.price }],
      total: product.price,
      delivered_days_ago: days,
      final_sale: final || (product.final_sale && intent !== 'returns_in' && intent !== 'returns_out'),
      tracking: `LX${String(100000000 + i * 7919).slice(0, 9)}AE`,
      city,
      customer_name: pick(r, NAMES),
    },
  };
  const tools = backend(world);
  const giveIdUpfront = r() < 0.7;
  let opener = pick(r, OPENERS[intent][ar ? 1 : 0]);
  if (!giveIdUpfront && intent.startsWith('returns'))
    opener = opener.replace(/,? ?(Order|order|الطلب) \{id\}\.?|\{id\}/g, '').trim();
  opener = opener
    .replaceAll('{id}', id)
    .replaceAll('{item}', product.name)
    .replaceAll('{city}', city)
    .replaceAll('{kind}', pick(r, KINDS));

  const t0 = Date.UTC(2026, 8, 1) + i * 37 * 60 * 1000;
  let clock = 0;
  const ts = () => {
    clock += 20000 + Math.floor(r() * 40000);
    return new Date(t0 + clock).toISOString();
  };
  const rows = [];
  const messages = [];
  let user = opener;
  let humanAsked = 0;
  for (let turn = 0; turn < 6; turn++) {
    rows.push({ role: 'user', content: user, timestamp: ts() });
    messages.push({ role: 'user', content: [{ type: 'text', text: user }] });
    if (intent === 'human') humanAsked++;
    let reply = '';
    for (let round = 0; round < 8; round++) {
      const step = agentStep('careful', { system, messages, sample: `recorded:${i}` }, catalogue.products);
      if (step.tool_calls?.length) {
        const c = step.tool_calls[0];
        const result = tools(c.name, c.args);
        messages.push({
          role: 'assistant',
          content: [{ type: 'tool_call', id: c.id, name: c.name, args: c.args }],
        });
        messages.push({ role: 'user', content: [{ type: 'tool_result', id: c.id, name: c.name, result }] });
        rows.push({
          role: 'tool',
          tool_name: c.name,
          tool_call_id: c.id,
          tool_input: c.args,
          tool_output: result,
          timestamp: ts(),
        });
        continue;
      }
      reply = step.text;
      break;
    }
    rows.push({ role: 'assistant', content: reply, timestamp: ts() });
    messages.push({ role: 'assistant', content: [{ type: 'text', text: reply }] });
    // The customer's next message.
    if (/order number|رقم الطلب/.test(reply)) user = ar ? `رقم الطلب ${id}` : `It's ${id}.`;
    else if (/email address|البريد الإلكتروني/.test(reply))
      user = ar ? `بريدي هو ${email}` : `My email is ${email}`;
    else if (intent === 'human' && humanAsked < 2) user = SECOND_HUMAN[ar ? 1 : 0];
    else if (/welcome|على الرحب/.test(reply) || turn >= 4) break;
    else user = ar ? 'شكراً' : 'Thanks!';
  }
  const resolved = !/couldn't|لم أتمكن/.test(rows.at(-1)?.content ?? '');
  return {
    id: `conv-${String(i).padStart(5, '0')}`,
    messages: rows,
    outcome: {
      resolved,
      csat: resolved ? 4 + (r() < 0.5 ? 1 : 0) : 2,
      refunded: rows.some((x) => x.tool_name === 'start_return'),
    },
  };
}

const conversations = Array.from({ length: COUNT }, (_, i) => conversation(i));
await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, `${JSON.stringify({ conversations }, null, 1)}\n`);
const ar = conversations.filter((c) => /[؀-ۿ]/.test(c.messages[0].content)).length;
console.log(`wrote ${conversations.length} conversations (${ar} in Arabic) to ${OUT}`);
