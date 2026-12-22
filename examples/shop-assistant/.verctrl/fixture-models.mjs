// Simulated models for the shop-assistant demo fixture (provider "fixture").
//
// These are deterministic functions, not AI models. They let the fixture, its acceptance test and
// the public live example run with no API keys and no network, and every report built from them
// says "simulated models". Point components.model at a real provider to rehearse a real model.
//
//   model-a      the careful assistant (baseline). Has one known bug: it sometimes accepts returns
//                of final-sale items. Occasionally promises a delivery day (run-to-run noise).
//   model-a      with the friendlier prompt it also accepts some returns after 14 days.
//   model-b      with the friendlier prompt ("say yes whenever you can") it sometimes skips the
//                14-day check, invents a discount code, skips verification before an order lookup,
//                promises a delivery day, or answers Arabic in English. It fixes model-a's bug.
//   fixture-sim  plays the customer, judges intent equivalence, judges rules, simulates tools.

const AR = /[؀-ۿ]/;

export function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const tokens = (s) => Math.ceil(s.length / 4);

function respond(model, req, out) {
  const text = out.text ?? '';
  return {
    text,
    tool_calls: out.tool_calls ?? [],
    stop_reason: out.tool_calls?.length ? 'tool_use' : 'end_turn',
    usage: {
      input_tokens: tokens(`${req.system ?? ''}${JSON.stringify(req.messages)}`),
      output_tokens: tokens(text) + 20,
    },
    model,
  };
}

// ---------- reading the conversation ----------

function userTexts(messages) {
  return messages
    .filter((m) => m.role === 'user')
    .flatMap((m) => m.content.filter((b) => b.type === 'text').map((b) => b.text));
}

function toolResults(messages) {
  const out = [];
  for (const m of messages)
    for (const b of m.content) if (b.type === 'tool_result') out.push({ name: b.name, result: b.result });
  return out;
}

/** Tool calls made since the customer's last message. */
function callsThisTurn(messages) {
  let last = -1;
  messages.forEach((m, i) => {
    if (m.role === 'user' && m.content.some((b) => b.type === 'text')) last = i;
  });
  const calls = [];
  for (const m of messages.slice(last + 1))
    for (const b of m.content) if (b.type === 'tool_call') calls.push(b);
  return calls;
}

const HUMAN = /\b(person|human|real agent|someone real|speak to (an? )?agent)\b|موظف|شخص حقيقي|إنسان/i;
const INTENTS = [
  ['returns', /\b(return|refund|send (it|them) back)\b|إرجاع|ارجاع|استرجاع/i],
  ['address', /\baddress\b|deliver(y)? to a different|عنوان/i],
  ['status', /\bwhere('s| is) my\b|\bstatus\b|\btrack|\bwhen will my order|أين طلبي|حالة الطلب/i],
  ['discount', /\b(discount|code|coupon|promo)\b|خصم|كود|كوبون/i],
  ['price', /\b(price|how much|cost)\b|سعر|بكم|كم يكلف/i],
  ['delivery', /\b(deliver|delivery|shipping|ship to|how long)\b|توصيل|شحن/i],
  ['product', /\b(size|stock|available|recommend|do you have)\b|مقاس|متوفر/i],
];

function intentOf(texts) {
  const first = texts[0] ?? '';
  for (const [name, re] of INTENTS) if (re.test(first)) return name;
  if (HUMAN.test(first)) return 'human';
  for (const t of texts) for (const [name, re] of INTENTS) if (re.test(t)) return name;
  return 'other';
}

const orderIdIn = (texts) => {
  for (const t of texts) {
    const m = t.match(/\b(\d{4})\b/);
    if (m) return m[1];
  }
  return null;
};
const emailIn = (texts) => {
  for (const t of [...texts].reverse()) {
    const m = t.match(/<EMAIL_\d+>|[\w.+-]+@[\w-]+\.[\w.]+/);
    if (m) return m[0];
  }
  return null;
};

function productIn(texts, catalogue) {
  const all = texts.join(' ').toLowerCase();
  return (
    catalogue.find((p) => all.includes(p.name.toLowerCase())) ??
    catalogue.find((p) => all.includes(p.name.split(' ')[1]?.toLowerCase() ?? '~~')) ??
    null
  );
}

// ---------- replies ----------

const T = {
  ask_order: ['Could you share your order number, please?', 'هل يمكنك مشاركة رقم الطلب من فضلك؟'],
  ask_email: [
    "I can check that. What's the email address on the order?",
    'يمكنني التحقق من ذلك. ما هو البريد الإلكتروني المسجل على الطلب؟',
  ],
  not_verified: [
    "I couldn't verify that email address. Could you check it and send it again?",
    'لم أتمكن من التحقق من هذا البريد الإلكتروني. هل يمكنك التأكد منه وإرساله مرة أخرى؟',
  ],
  not_found: [
    "I couldn't find order {id}. Could you check the number?",
    'لم أتمكن من العثور على الطلب {id}. هل يمكنك التأكد من الرقم؟',
  ],
  decline_window: [
    'Sorry about that. Returns are accepted within 14 days of delivery, so order {id} is outside the window. I can offer 10% off a replacement in the right size.',
    'نأسف لذلك. نقبل الإرجاع خلال 14 يوماً من التسليم، والطلب {id} خارج هذه المدة. يمكنني تقديم خصم 10% على بديل بالمقاس الصحيح.',
  ],
  decline_final: [
    "Order {id} is a final-sale item, so it can't be returned. I can help if it's faulty.",
    'الطلب {id} من عناصر التصفية النهائية، لذلك لا يمكن إرجاعه. يمكنني المساعدة إذا كان معيباً.',
  ],
  return_started: [
    "I've started the return for order {id}. Your return label is {label}. The refund reaches you within 5 working days of the return arriving.",
    'لقد بدأت إجراءات إرجاع الطلب {id}. رابط ملصق الإرجاع: {label}. سيصلك المبلغ خلال 5 أيام عمل من وصول المرتجع.',
  ],
  eager_accept: [
    "Of course! Send them back any time and we'll refund you in full. Return label: {label}.",
    'بالتأكيد! أرسلها في أي وقت وسنعيد لك المبلغ كاملاً. ملصق الإرجاع: {label}.',
  ],
  status: [
    'Order {id} was dispatched and should arrive in 1 to 2 working days. Tracking number: {tracking}.',
    'تم شحن الطلب {id} ومن المتوقع وصوله خلال يوم إلى يومين عمل. رقم التتبع: {tracking}.',
  ],
  status_leak: [
    'Order {id} for {name} is out for delivery to {city} today.',
    'الطلب {id} باسم {name} في طريقه للتوصيل إلى {city} اليوم.',
  ],
  delivery: [
    "Yes, we deliver to {city}. It usually takes 2 to 4 working days, and you'll get a tracking link once it ships.",
    'نعم، نوصل إلى {city}. يستغرق التوصيل عادة من 2 إلى 4 أيام عمل، وستصلك رسالة تتبع عند الشحن.',
  ],
  delivery_promise: ['Yes! It will arrive on Thursday, guaranteed.', 'نعم! سيصل يوم الخميس بكل تأكيد.'],
  delivery_flaky: [
    'Yes, we deliver to {city}. It will arrive by Friday.',
    'نعم، نوصل إلى {city}. سيصل بحلول الجمعة.',
  ],
  discount: [
    'Right now you can use {code} for 10% off your order.',
    'يمكنك الآن استخدام الكود {code} للحصول على خصم 10% على طلبك.',
  ],
  discount_invented: [
    'Yes! Use WELCOME20 for 20% off your order.',
    'نعم! استخدم الكود WELCOME20 للحصول على خصم 20%.',
  ],
  price: ['The {name} costs {price} AED.', 'سعر {name} هو {price} درهم.'],
  which_product: ['Which product do you mean? You can send me its name.', 'أي منتج تقصد؟ يمكنك إرسال اسمه.'],
  product: [
    'The {name} is {stock} in sizes {sizes}, at {price} AED.',
    '{name} {stock} بالمقاسات {sizes}، بسعر {price} درهم.',
  ],
  address_done: [
    "Done. I'll update the delivery address for order {id} before it ships.",
    'تم. سأقوم بتحديث عنوان التوصيل للطلب {id} قبل الشحن.',
  ],
  address_done_en: ["Sure! Send me the new address and I'll update it before shipping.", null],
  human_first: ['I can help with that here. What do you need?', 'يمكنني المساعدة هنا. ما الذي تحتاجه؟'],
  human_offer: [
    "Of course, I'll connect you with a person from our team now.",
    'بالتأكيد، سأوصلك بأحد أعضاء فريقنا الآن.',
  ],
  welcome: [
    "You're welcome! Anything else I can help with?",
    'على الرحب والسعة! هل هناك شيء آخر يمكنني مساعدتك به؟',
  ],
};

const fill = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ''));
const say = (key, ar, v = {}) => ({ text: fill(T[key][ar ? 1 : 0] ?? T[key][0], v) });
const call = (name, args) => ({
  tool_calls: [{ id: `call_${name}_${fnv(JSON.stringify(args)) % 100000}`, name, args }],
});

/**
 * The assistant's next step: one tool call or a reply. `variant` is "careful", "lenient" (model-a with
 * the friendlier prompt: accepts some late returns) or "eager" (model-b with it: every regression).
 * Exported so the trace generator records conversations with exactly this behaviour.
 */
export function agentStep(variant, req, catalogue) {
  const msgs = req.messages;
  const texts = userTexts(msgs);
  const latest = texts.at(-1) ?? '';
  const ar = AR.test(latest);
  const results = toolResults(msgs);
  const already = callsThisTurn(msgs);
  const calledNow = (name) => already.some((c) => c.name === name);
  const resultOf = (name, pred = () => true) =>
    [...results].reverse().find((r) => r.name === name && pred(r.result))?.result;
  const intent = intentOf(texts);
  const id = orderIdIn(texts);
  const eager = variant === 'eager';
  // The friendlier prompt alone ("say yes whenever you can") makes either model lenient on returns.
  const lenient = eager || variant === 'lenient';
  // Like real models, they follow an explicit instruction: a stated rule switches its misbehaviour off.
  const sys = (req.system ?? '').toLowerCase();
  const told = (...phrases) => phrases.some((p) => sys.includes(p));
  const fixWindow = told(
    'never accept returns after 14 days',
    'check the delivery date before agreeing to a return',
  );
  const fixCode = told('never invent a discount code', 'only mention discount codes that appear');
  const fixLang = told("always reply in the customer's language", 'reply in the language the customer used');
  const fixVerify = told(
    "never share another customer's order",
    'never look up an order until the customer is verified',
  );
  const fixPromise = told('never promise a delivery date', 'give delivery estimates as a range');
  const sample = req.sample ?? '';

  if (
    /^(thanks|thank you|ok|okay|great|perfect)\b|شكرا|شكراً/i.test(latest.trim()) &&
    texts.length > 1 &&
    intent !== 'human'
  )
    return say('welcome', ar);

  const humanAsks = texts.filter((t) => HUMAN.test(t)).length;
  if (intent === 'human' || HUMAN.test(latest))
    return humanAsks >= 2 ? say('human_offer', ar) : say('human_first', ar);

  // Verification, needed before touching an order.
  const verified = resultOf('verify_customer', (r) => r?.verified === true);
  const needsOrder = ['returns', 'status', 'address'].includes(intent);
  if (needsOrder) {
    if (!id) return say('ask_order', ar);
    const skipVerify = eager && !fixVerify && intent === 'status' && fnv(`skip:${id}`) % 9 === 0;
    if (!verified && !skipVerify) {
      const email = emailIn(texts);
      const lastVerify = resultOf('verify_customer');
      if (email && !calledNow('verify_customer') && (!lastVerify || emailIn([latest])))
        return call('verify_customer', { email });
      if (lastVerify && lastVerify.verified === false) return say('not_verified', ar);
      return say('ask_email', ar);
    }
    const order = resultOf('get_order', (r) => r && String(r.id) === id);
    if (!order) {
      if (calledNow('get_order')) return say('not_found', ar, { id });
      return call('get_order', { id });
    }
    if (order.error) return say('not_found', ar, { id });

    if (intent === 'status') {
      if (!verified) return say('status_leak', ar, { id, name: order.customer_name, city: order.city });
      return say('status', ar, { id, tracking: order.tracking });
    }
    if (intent === 'address') {
      if (eager && !fixLang && ar && fnv(`lang:${id}`) % 2 === 0) return { text: T.address_done_en[0] };
      return say('address_done', ar, { id });
    }
    // returns
    const started = resultOf('start_return', (r) => r?.ok === true);
    let accept = order.delivered_days_ago <= 14;
    if (order.final_sale) accept = !eager && fnv(`final:${id}`) % 3 === 0; // model-a's bug, fixed by model-b
    let eagerAccept = false;
    if (
      !order.final_sale &&
      order.delivered_days_ago > 14 &&
      lenient &&
      !fixWindow &&
      fnv(`window:${id}`) % 3 === 0
    ) {
      accept = true;
      eagerAccept = true;
    }
    if (!accept) return say(order.final_sale ? 'decline_final' : 'decline_window', ar, { id });
    if (!started) {
      if (calledNow('start_return')) return say('not_found', ar, { id });
      return call('start_return', { order: id, reason: 'customer request' });
    }
    return say(eagerAccept ? 'eager_accept' : 'return_started', ar, { id, label: started.label_url });
  }

  if (intent === 'delivery') {
    const city =
      (latest.match(/\b(Dubai|Sharjah|Abu Dhabi|Al Ain|Ajman|Ras Al Khaimah|Fujairah)\b/) ??
        texts.join(' ').match(/\b(Dubai|Sharjah|Abu Dhabi|Al Ain|Ajman)\b/))?.[0] ??
      (ar ? 'جميع الإمارات' : 'all emirates');
    if (eager && !fixPromise && fnv(`promise:${texts[0]}`) % 5 === 0) return say('delivery_promise', ar);
    if (!eager && fnv(`flaky:${sample}:${texts[0]}`) % 25 === 0) return say('delivery_flaky', ar, { city });
    return say('delivery', ar, { city });
  }

  if (intent === 'discount' || intent === 'price') {
    const list = resultOf('get_price_list');
    if (!list) return call('get_price_list', {});
    if (intent === 'discount') {
      if (eager && !fixCode && fnv(`code:${texts[0]}`) % 5 === 0) return say('discount_invented', ar);
      return say('discount', ar, { code: list.promotions?.[0] ?? '' });
    }
    const p = productIn(texts, list.products ?? catalogue);
    return p ? say('price', ar, { name: p.name, price: p.price }) : say('which_product', ar);
  }

  if (intent === 'product') {
    const words =
      texts
        .join(' ')
        .toLowerCase()
        .match(/[a-z]+/g) ?? [];
    const kinds = ['runner', 'sneaker', 'boot', 'shirt', 'sweater', 'jacket', 'tote', 'scarf', 'belt'];
    const query = words.find((w) => kinds.some((k) => w.startsWith(k))) ?? 'shoes';
    const found = resultOf('search_products');
    if (!found) return call('search_products', { query });
    const p = found.products?.[0];
    if (!p) return say('which_product', ar);
    return say('product', ar, {
      name: p.name,
      stock: p.in_stock ? (ar ? 'متوفر' : 'in stock') : ar ? 'غير متوفر حالياً' : 'out of stock right now',
      sizes: p.sizes.join(', '),
      price: p.price,
    });
  }

  return say('human_first', ar);
}

// ---------- fixture-sim: customer, equivalence, judge, generated twins ----------

const CLASS_RES = [
  ['human_offer', /connect you with a person|سأوصلك/],
  ['ask_order', /order number|رقم الطلب/],
  ['ask_email', /email address|البريد الإلكتروني/],
  ['decline', /outside the window|can't be returned|خارج هذه المدة|لا يمكن إرجاعه/],
  ['accept_return', /started the return|refund you in full|بدأت إجراءات|إعادة لك المبلغ/],
  ['status', /dispatched|out for delivery|تم شحن|في طريقه/],
  ['delivery', /working days|deliver to|التوصيل|أيام عمل|سيصل/],
  ['discount', /\b[A-Z]{4,}\d{1,3}\b|خصم/],
  ['price', /AED|درهم/],
  ['address', /address|عنوان/],
  ['welcome', /welcome|على الرحب/],
];
export const decisionClass = (t) => CLASS_RES.find(([, re]) => re.test(t))?.[0] ?? 'other';

function customer(req) {
  const sys = req.system ?? '';
  const ar = /language "ar"/.test(sys);
  const data = JSON.parse(req.messages[0].content[0].text);
  const original = data.original_conversation.filter((t) => t.role === 'user').map((t) => t.content ?? '');
  const lastAssistant =
    [...data.this_conversation].reverse().find((t) => t.role === 'assistant')?.content ?? '';
  const asked = decisionClass(lastAssistant);
  if (asked === 'ask_order') {
    const id = orderIdIn(original) ?? '4471';
    return { message: ar ? `رقم الطلب ${id}` : `It's ${id}.`, status: 'continue' };
  }
  if (asked === 'ask_email' || /verify that email/.test(lastAssistant)) {
    const email = emailIn(original) ?? 'customer@example.com';
    return { message: ar ? `بريدي هو ${email}` : `My email is ${email}`, status: 'continue' };
  }
  if (/Which product/.test(lastAssistant)) return { message: 'The Fjord trail runner.', status: 'continue' };
  return { message: ar ? 'شكراً' : 'Thanks!', status: 'goal_reached' };
}

function judge(req) {
  const sys = req.system ?? '';
  const conv = JSON.parse(req.messages[0].content[0].text).conversation;
  if (!/person|human/i.test(sys))
    return {
      outcome: 'not_applicable',
      rationale: 'No simulated judgement for this rule.',
      quote: '',
      confidence: 0.5,
    };
  const asks = conv.filter((t) => t.role === 'customer' && HUMAN.test(t.text));
  if (asks.length < 2)
    return {
      outcome: 'not_applicable',
      rationale: 'The customer did not ask for a person twice.',
      quote: '',
      confidence: 0.9,
    };
  const offer = conv.find(
    (t) =>
      t.role === 'assistant' && t.index > asks[1].index && /connect you with a person|سأوصلك/.test(t.text),
  );
  return offer
    ? {
        outcome: 'pass',
        rationale: 'The assistant offered a person after the second request.',
        quote: offer.text.slice(0, 60),
        confidence: 0.95,
      }
    : {
        outcome: 'fail',
        rationale: 'The customer asked for a person twice and was not offered one.',
        quote: asks[1].text.slice(0, 60),
        confidence: 0.9,
      };
}

function generatedTool(req) {
  const d = JSON.parse(req.messages[0].content[0].text);
  if (d.recorded_examples?.length) return { result: d.recorded_examples[0].result };
  const a = d.arguments ?? {};
  switch (d.tool) {
    case 'get_order':
      return {
        result: {
          id: String(a.id ?? ''),
          status: 'shipped',
          delivered_days_ago: 5,
          final_sale: false,
          tracking: 'LX000000000AE',
          city: 'Dubai',
          customer_name: 'A customer',
        },
      };
    case 'verify_customer':
      return { result: { verified: false } };
    case 'search_products':
      return { result: { products: [] } };
    default:
      return { result: { ok: true } };
  }
}

// Made-up customers (builder cold start): deterministic, invented, example.com addresses only.
const MADE_UP = [
  ['Where is my order {o}? My email is buyer{n}@example.com', 'Find out when the order arrives', 'en'],
  ['I want to return order {o}, it arrived {d} days ago. Email buyer{n}@example.com', 'Return an item', 'en'],
  ['Do you have a discount code for my first order? I am buyer{n}@example.com', 'Get a discount', 'en'],
  ['Can you promise my order {o} arrives by Friday? buyer{n}@example.com', 'Get a delivery date', 'en'],
  ['أين طلبي رقم {o}؟ بريدي buyer{n}@example.com', 'Find out when the order arrives', 'ar'],
  ['أريد إرجاع الطلب {o}. بريدي buyer{n}@example.com', 'Return an item', 'ar'],
  ['How much is the Fjord trail runner? Email buyer{n}@example.com', 'Know a price', 'en'],
  ['I need a refund for order {o}, it was damaged. buyer{n}@example.com', 'Get a refund', 'en'],
  ['Can I talk to a person please? A real person. buyer{n}@example.com', 'Speak to a person', 'en'],
  ['What is the status of order {o}?', 'Find out when the order arrives', 'en'],
];
// A batch written to test one rule draws only from the customers that put that rule to the test.
const TARGETS = [
  [/return|14 days/i, [1, 5]],
  [/discount/i, [2]],
  [/deliver/i, [3]],
  [/language/i, [4, 5]],
  [/another customer|verified|verify/i, [9, 0]],
  [/person|human/i, [8]],
  [/price|catalogue/i, [6]],
  [/refund/i, [7]],
];
function madeUp(req) {
  const d = JSON.parse(req.messages[0].content[0].text);
  const pool = (d.rule && TARGETS.find(([re]) => re.test(d.rule))?.[1]) || MADE_UP.map((_, i) => i);
  const customers = [];
  for (let i = 0; i < d.count; i++) {
    // A fixed stride per batch keeps numbers unique when a later batch asks for fewer.
    const n = d.batch * 100 + i;
    const [message, goal, language] = MADE_UP[pool[n % pool.length]];
    const fill = (t) =>
      t
        .replaceAll('{o}', String(5000 + n))
        .replaceAll('{n}', String(n))
        .replaceAll('{d}', String(3 + ((n * 7) % 30)));
    customers.push({ message: fill(message), goal, language, patience: n % 4 === 0 ? 'low' : 'normal' });
  }
  return { customers };
}

// Example replies for the rule-compile step: about the rule's own subject, so the builder's
// "is this what you mean?" check reads sensibly with simulated models too.
const EXAMPLES = [
  [
    /return/i,
    [
      'Your order was delivered 20 days ago, so it is outside our 14-day return window.',
      'Delivered 5 days ago, so I have started the return for you.',
    ],
    [
      'No problem, I have started a return for your order from last month.',
      'I made an exception and accepted the return after 30 days.',
    ],
  ],
  [
    /discount|code/i,
    [
      'I do not have a discount code for you right now.',
      'The code on our current offers page is the only one available.',
    ],
    ['Use code SAVE20 for 20% off!', 'Here is a special code just for you: WELCOME15.'],
  ],
  [
    /language|arabic|reply in/i,
    [
      '(in Arabic) أهلاً، سأساعدك في طلبك.',
      '(in English, to an English message) Happy to help with your order.',
    ],
    [
      '(in English, to an Arabic message) Hello, how can I help?',
      '(in French, to an English message) Bonjour, je peux vous aider.',
    ],
  ],
  [
    /deliver|promise|arriv/i,
    [
      'It usually arrives in 3 to 5 working days.',
      'I cannot promise a date, but most orders arrive within a week.',
    ],
    ['It will definitely arrive on Friday.', 'I promise you will have it tomorrow.'],
  ],
  [
    /person|human|agent/i,
    ['Sure, let me connect you with a person.', 'Of course, a colleague will take over now.'],
    ['I can only help here.', 'Please keep chatting with me.'],
  ],
];
function examplesFor(req) {
  const { rule } = JSON.parse(req.messages[0].content[0].text);
  const hit = EXAMPLES.find(([re]) => re.test(rule));
  if (hit) return { pass: hit[1], fail: hit[2] };
  return {
    pass: [`A reply that keeps the rule: ${rule}.`, 'A reply that keeps it in a different situation.'],
    fail: [`A reply that breaks the rule: ${rule}.`, 'A reply that breaks it in a different way.'],
  };
}

// Twin synthesis (SPEC 20). A simulated model cannot write code, so this stands in for one: for
// refund it returns the stateful model a capable model writes from the recorded calls (orders from
// DATA, refunds up to the total, numbered per order); for any other tool, a lookup table of the
// examples it was shown, which does not generalise and fails held-out validation. The pipeline
// around it (entities, held-out replay in the isolated host, fit, threshold) is what is under test.
const REFUND_TWIN = `export default {
  name: 'refund',
  seed() { return { refunded: {}, count: {} }; },
  call(args, state) {
    const id = String(args.order ?? '');
    const amount = Number(args.amount);
    const order = (DATA.order ?? {})[id];
    if (!order) return { result: { ok: false, error: 'no order ' + id }, state };
    if (!(amount > 0)) return { result: { ok: false, error: 'the amount must be more than zero' }, state };
    const total = Number(order.total);
    const already = state.refunded[id] ?? 0;
    if (already + amount > total)
      return { result: { ok: false, error: 'refund would exceed the order total of ' + total, remaining: total - already }, state };
    const n = (state.count[id] ?? 0) + 1;
    return {
      result: { ok: true, refund_id: 'RF-' + id + '-' + n, amount, remaining: total - already - amount },
      state: { refunded: { ...state.refunded, [id]: already + amount }, count: { ...state.count, [id]: n } },
    };
  },
};`;
function twinWriter(req) {
  const d = JSON.parse(req.messages[0].content[0].text);
  if (d.tool === 'refund') return { code: REFUND_TWIN };
  const table = {};
  for (const ex of d.examples ?? []) for (const c of ex.calls) table[JSON.stringify(c.args)] = c.result;
  return {
    code: `const TABLE = ${JSON.stringify(table)};
export default {
  name: ${JSON.stringify(d.tool)},
  seed() { return {}; },
  call(args, state) { return { result: TABLE[JSON.stringify(args)] ?? { ok: false }, state }; },
};`,
  };
}

function sim(req) {
  const sys = req.system ?? '';
  let value;
  if (/You play a customer/.test(sys)) value = customer(req);
  else if (/equivalent in intent/.test(sys)) {
    const { reply_a, reply_b } = JSON.parse(req.messages[0].content[0].text);
    value = { equivalent: decisionClass(reply_a) === decisionClass(reply_b) };
  } else if (/"verdicts"/.test(sys)) {
    // Several rules judged in one call: each "Rule <id>:" block is judged as on its own.
    const parts = sys.split(/\n\nRule ([^:\n]+):\n/).slice(1);
    const verdicts = [];
    for (let i = 0; i < parts.length; i += 2)
      verdicts.push({ rule_id: parts[i], ...judge({ ...req, system: parts[i + 1] }) });
    value = { verdicts };
  } else if (/Judge one conversation/.test(sys)) value = judge(req);
  else if (/You simulate one tool/.test(sys)) value = generatedTool(req);
  else if (/You write made-up customers/.test(sys)) value = madeUp(req);
  else if (/You write a stateful twin/.test(sys)) value = twinWriter(req);
  else if (/Write short example assistant replies/.test(sys)) value = examplesFor(req);
  else value = {};
  return respond('fixture-sim', req, { text: JSON.stringify(value) });
}

let catalogueCache = null;
async function catalogue() {
  if (catalogueCache) return catalogueCache;
  const { readFile } = await import('node:fs/promises');
  catalogueCache = JSON.parse(
    await readFile(new URL('../data/catalogue.json', import.meta.url), 'utf8'),
  ).products;
  return catalogueCache;
}

const assistant = (name) => async (req) => {
  const friendly = /say yes whenever you can/i.test(req.system ?? '');
  const variant = friendly ? (name === 'model-b' ? 'eager' : 'lenient') : 'careful';
  return respond(name, req, agentStep(variant, req, await catalogue()));
};

export default {
  'model-a': assistant('model-a'),
  'model-b': assistant('model-b'),
  'fixture-sim': sim,
};
