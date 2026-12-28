import type { Provider } from '@verctrl/core';
import { serviceAt, serviceNamed } from '@verctrl/llm';

/**
 * Finds the AI models an app uses, by reading its source code. Static only: the code is never run.
 * Works for the usual ways to name a model: a literal next to `model`, a constant, a provider call such as
 * google('…'), or an environment variable with a default.
 */
export interface FoundModel {
  name: string;
  provider: Provider;
  line: number;
  /** Position in the file, so a prompt can be matched with the model next to it. */
  at: number;
  /** The environment variable that overrides it, when the code reads one. */
  env?: string;
  base_url?: string;
  /** How this code writes a name for each provider, when it puts one in front: 'openai:gpt-…', 'gemini/…'. */
  prefixes?: Partial<Record<Provider, string>>;
}

const FAMILIES: [Provider, RegExp][] = [
  ['anthropic', /^claude-/i],
  ['google', /^(gemini|gemma)-/i],
  ['openai', /^(gpt-|chatgpt-|o[1-9](-|$)|ft:gpt)/i],
  [
    'openai-compatible',
    /^(llama|meta-llama|mistral|mixtral|ministral|magistral|codestral|deepseek|qwen|grok|command-|kimi|glm-|phi-|nova-|sonar)/i,
  ],
];
const VENDOR =
  /^(anthropic|openai|google|meta-llama|mistralai|deepseek|qwen|x-ai|cohere|amazon|perplexity|moonshotai|z-ai)\//i;
/** Provider calls of the common SDKs: google('…'), openai.chat('…'), bedrock('…'). */
const CALLS: Record<string, Provider> = {
  anthropic: 'anthropic',
  google: 'google',
  vertex: 'google',
  openai: 'openai',
  bedrock: 'openai-compatible',
  azure: 'openai-compatible',
  openrouter: 'openai-compatible',
  groq: 'openai-compatible',
  mistral: 'openai-compatible',
  xai: 'openai-compatible',
  deepseek: 'openai-compatible',
  gateway: 'openai-compatible',
  togetherai: 'openai-compatible',
  fireworks: 'openai-compatible',
  cerebras: 'openai-compatible',
  perplexity: 'openai-compatible',
  cohere: 'openai-compatible',
  moonshotai: 'openai-compatible',
  huggingface: 'openai-compatible',
  ollama: 'openai-compatible',
  lmstudio: 'openai-compatible',
};
/** Frameworks that write the provider in front of the name: `openai:…` (LangChain, Pydantic AI), `gemini/…` (LiteLLM). */
const PREFIXES: Record<string, Provider> = {
  openai: 'openai',
  'openai-chat': 'openai',
  'openai-responses': 'openai',
  anthropic: 'anthropic',
  google: 'google',
  gemini: 'google',
  google_genai: 'google',
  'google-genai': 'google',
  'google-gla': 'google',
  'google-vertex': 'google',
  google_vertexai: 'google',
  vertex_ai: 'google',
  groq: 'openai-compatible',
  mistral: 'openai-compatible',
  mistralai: 'openai-compatible',
  deepseek: 'openai-compatible',
  xai: 'openai-compatible',
  grok: 'openai-compatible',
  openrouter: 'openai-compatible',
  together: 'openai-compatible',
  together_ai: 'openai-compatible',
  bedrock: 'openai-compatible',
  bedrock_converse: 'openai-compatible',
  azure: 'openai-compatible',
  azure_openai: 'openai-compatible',
  azure_ai: 'openai-compatible',
  ollama: 'openai-compatible',
  fireworks: 'openai-compatible',
  fireworks_ai: 'openai-compatible',
  cohere: 'openai-compatible',
  cerebras: 'openai-compatible',
  perplexity: 'openai-compatible',
  moonshot: 'openai-compatible',
  huggingface: 'openai-compatible',
  nvidia_nim: 'openai-compatible',
  vercel: 'openai-compatible',
  lm_studio: 'openai-compatible',
};
const LITELLM = /\b(litellm|LiteLlm|crewai)\b/;

/** A name with its provider in front, taken apart. `slash`: also `gemini/…`, which elsewhere is part of the name. */
export function splitPrefix(
  raw: string,
  slash = false,
): { prefix: string; provider: Provider; name: string } | null {
  const m = /^([a-z][a-z_-]*)([:/])(.+)$/.exec(raw);
  if (!m || (m[2] === '/' && !slash && m[1] !== 'gemini')) return null;
  const provider = Object.hasOwn(PREFIXES, m[1] as string) ? PREFIXES[m[1] as string] : undefined;
  return provider ? { prefix: `${m[1]}${m[2]}`, provider, name: m[3] as string } : null;
}

function prefixesLike(own: { prefix: string; provider: Provider }, text = ''): FoundModel['prefixes'] {
  const sep = own.prefix.at(-1);
  const google = sep === '/' ? 'gemini/' : /pydantic_ai/.test(text) ? 'google-gla:' : 'google_genai:';
  return { openai: `openai${sep}`, anthropic: `anthropic${sep}`, google, [own.provider]: own.prefix };
}

/** What an environment variable must hold for this code to use this model. */
export const spelled = (prefixes: FoundModel['prefixes'], provider: Provider, name: string) =>
  `${prefixes?.[provider] ?? ''}${name}`;

/** A model named by an environment variable, with how it was spelled. */
export function modelFromEnv(raw: string, found?: FoundModel) {
  const p = splitPrefix(
    raw,
    Object.values(found?.prefixes ?? {}).some((x) => x.endsWith('/')),
  );
  return p
    ? { name: p.name, provider: p.provider, prefixes: found?.prefixes ?? prefixesLike(p) }
    : { name: raw, provider: undefined, prefixes: found?.prefixes };
}

/** Not chat models: they answer no customer. */
const OTHER_KIND = /embed|whisper|tts|dall-e|image|imagen|veo|moderation|transcribe|realtime|audio/i;

/** The provider a model name belongs to, or null when the name does not say. */
export function providerOf(name: string): Provider | null {
  if (VENDOR.test(name)) return 'openai-compatible';
  return FAMILIES.find(([, re]) => re.test(name))?.[0] ?? null;
}

/**
 * The provider for a model picked at run time: a name of one of the big three moves to its own provider,
 * so switching from one company's model to another's needs no other change. A custom endpoint stays.
 */
export function providerFor(name: string, configured: Provider): Provider {
  if (configured === 'openai-compatible' || configured === 'fixture') return configured;
  const own = providerOf(name);
  return own && own !== 'openai-compatible' ? own : configured;
}

/** The company whose SDK a file imports. A framework that reaches many of them says nothing. */
export function sdkProvider(text: string): Provider | null {
  if (
    /["'\s(]@anthropic-ai\/|@ai-sdk\/anthropic|\b(?:from|import) anthropic\b|langchain[_/-]anthropic/.test(
      text,
    )
  )
    return 'anthropic';
  if (/@google\/gen|google\.gen|google import genai|@ai-sdk\/google|langchain[_/-]google/.test(text))
    return 'google';
  if (
    /(?:from|require\(|import)\s*["']openai["'/]|@ai-sdk\/openai["']|\b(?:from|import) openai\b|langchain[_/-]openai/.test(
      text,
    )
  )
    return 'openai';
  return null;
}

/** Any sign of an AI model, in any language: an SDK, a service's address, a model of a known family. */
const AI_SIGN =
  /\b(anthropic|openai|azureopenai|chatopenai|generativelanguage|generativeai|genai|aiplatform|bedrock-?runtime|langchain\w*|langgraph|litellm|llamaindex|semantickernel|spring\.ai|ollama|openrouter|huggingface|mistralai|vllm|chat\/completions|11434)\b|\b(gemini|gpt)-\d|\bclaude-[a-z]*-?\d|\bAI\.run\(/i;
export const looksLikeAi = (source: string, path: string) => AI_SIGN.test(withoutComments(source, path));

export const AI_IMPORT =
  /(?:from|import|require\()\s*\(?["']?(?:@anthropic-ai\/|anthropic\b|openai\b|@google\/gen|google\.gen|google import genai|@ai-sdk\/|ai["']|langchain|@langchain|llama_index|llamaindex|litellm|groq|mistralai|@mistralai|ollama|@openrouter|pydantic_ai|agents\b|@openai\/agents|google\.adk|@google\/adk|@mastra\/|crewai)/;

/** The text with comments blanked out, every other character where it was. */
export function withoutComments(text: string, path: string): string {
  const py = /\.py$/i.test(path);
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === '"' || c === "'" || (c === '`' && !py)) {
      const triple = py && text.startsWith(c.repeat(3), i);
      const q = triple ? c.repeat(3) : c;
      let j = i + q.length;
      while (j < text.length && !text.startsWith(q, j)) {
        if (text[j] === '\\') j++;
        else if (text[j] === '\n' && !triple && c !== '`') break;
        j++;
      }
      out += text.slice(i, Math.min(text.length, j + q.length));
      i = j + q.length;
      continue;
    }
    const line = py ? c === '#' : text.startsWith('//', i);
    const block = !py && text.startsWith('/*', i);
    if (line || block) {
      let end = text.indexOf(line ? '\n' : '*/', i);
      end = end < 0 ? text.length : line ? end : end + 2;
      out += text.slice(i, end).replace(/[^\n]/g, ' ');
      i = end;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const ENV =
  /(?:process\.env\.|import\.meta\.env\.|env\.)([A-Z][A-Z0-9_]*)|(?:getenv|environ\.get)\(\s*["']([A-Z][A-Z0-9_]*)["']|environ\[\s*["']([A-Z][A-Z0-9_]*)["']/g;
const NAME = '["\']([A-Z][A-Z0-9_]*)["\']';
/** The literal is what the code uses when a variable is not set: `process.env.X ?? '…'`, `os.getenv("X", "…")`. */
const DEFAULT_OF = [
  new RegExp(
    `(?:process\\.env|import\\.meta\\.env|\\benv)(?:\\.([A-Z][A-Z0-9_]*)|\\[\\s*${NAME}\\s*\\])(?:\\?*\\.trim\\(\\))?\\s*(?:!|as\\s+\\w+)?\\s*\\)*\\s*(?:\\?\\?|\\|\\|)\\s*$`,
  ),
  new RegExp(
    `(?:getenv|environ\\.get|\\benv\\.get|\\benv|\\bconfig)\\(\\s*${NAME}\\s*,\\s*(?:default\\s*=\\s*)?$`,
  ),
  new RegExp(`(?:getenv\\(|environ\\.get\\(|environ\\[)\\s*${NAME}\\s*[)\\]]\\s*or\\s*$`),
];
/** Never the name of a model, whatever the code around it looks like. */
const SECRET = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|(^|_)(URL|URI|HOST|ENDPOINT)(_|$)/;

function defaultOf(before: string): { env: string; at: number } | null {
  for (const re of DEFAULT_OF) {
    const m = re.exec(before);
    const env = m?.[1] ?? m?.[2];
    if (m && env && !SECRET.test(env)) return { env, at: m.index };
  }
  return null;
}

const CLIENT =
  /(?:\b(\w+)\s*(?::\s*[\w.]+\s*)?=\s*(?:await\s+)?(?:new\s+)?(?:[\w]+\.)?)?\b((?:Async)?(?:Azure)?OpenAI|ChatOpenAI|createOpenAI(?:Compatible)?|OpenAI(?:Compatible)?(?:Provider|Model|ChatModel)|OpenAILike|LiteLlm|ChatLiteLLM|completion)\s*\(/g;

interface Client {
  from: number;
  to: number;
  variable?: string;
  base?: string;
}

/**
 * The model clients a file makes, and the address each one was given. Only an address handed to a client counts: any
 * other one in the file (the app's own API) must never receive a key or a chat.
 */
function clientsIn(text: string): Client[] {
  const out: Client[] = [];
  for (const m of text.matchAll(CLIENT)) {
    const from = m.index + m[0].length;
    let depth = 1;
    let to = from;
    for (; to < text.length && depth && to - from < 3000; to++)
      if (text[to] === '(') depth++;
      else if (text[to] === ')') depth--;
    const args = text.slice(from, to);
    const key = /(?:base_?url|api_?base)["']?\s*[:=]\s*/i.exec(args);
    const value = key ? args.slice(key.index + key[0].length) : '';
    const url =
      /^[^,\n{}]{0,120}?["'`](https?:\/\/[^"'`\s$]+)["'`]/.exec(value)?.[1] ??
      (/^[A-Za-z_]\w*/.test(value)
        ? new RegExp(
            `\\b${/^\w+/.exec(value)?.[0]}\\s*(?::\\s*\\w+\\s*)?=\\s*["'\`](https?://[^"'\`\\s$]+)["'\`]`,
          ).exec(text)?.[1]
        : undefined);
    out.push({
      from: m.index,
      to,
      ...(m[1] ? { variable: m[1] } : {}),
      ...(url && !/\/\/api\.openai\.com/.test(url) ? { base: url } : {}),
    });
  }
  return out;
}

/** The address of the client that makes this call, when the code says which one that is. */
function baseFor(clients: Client[], text: string, at: number): string | undefined {
  const inside = clients.find((c) => at >= c.from && at < c.to);
  if (inside) return inside.base;
  const before = text.slice(Math.max(0, at - 600), at);
  const used = [
    ...before.matchAll(/\b(\w+)\s*(?:\.(?:beta|chat|responses|completions|languageModel)\b|\(\s*$)/g),
  ].at(-1)?.[1];
  const named = clients.filter((c) => c.variable && c.variable === used);
  if (named.length) return named.at(-1)?.base;
  const bases = new Set(clients.map((c) => c.base));
  return bases.size === 1 ? [...bases][0] : undefined;
}

/** Every model named in a source file, in the order they appear. */
export function modelsInSource(source: string, path: string): FoundModel[] {
  const text = withoutComments(source, path);
  const lineOf = (at: number) => text.slice(0, at).split('\n').length;
  const usesAi = AI_IMPORT.test(text);
  const clients = clientsIn(text);
  const slash = LITELLM.test(text);
  const out: FoundModel[] = [];
  for (const m of text.matchAll(/(["'`])([A-Za-z][\w.:/@-]{1,90})\1/g)) {
    const raw = m[2] as string;
    const at = m.index;
    const split = splitPrefix(raw, slash);
    const name = split?.name ?? raw;
    const whole = text.slice(Math.max(0, at - 160), at);
    const variable = defaultOf(whole);
    // What surrounds the whole expression, variable included.
    const before = variable ? whole.slice(0, variable.at) : whole;
    const call = /([A-Za-z_]\w*)(?:\.\w+)*\(\s*$/.exec(before)?.[1]?.toLowerCase();
    const viaCall = call && Object.hasOwn(CALLS, call) ? CALLS[call] : undefined;
    const nextToModel = /\bmodel(?:_?name|_?id)?["']?\s*[:=]\s*$/i.test(before);
    const family = split?.provider ?? providerOf(name);
    // A family name alone is not a model: 'claude-code' and 'gemini-cli' are tools. Every model id has a number.
    const known = family && (!split || usesAi) && (/\d/.test(name) || /latest/.test(name));
    if (!known && !(usesAi && (viaCall || (nextToModel && /[-\d]/.test(name))) && !/^[A-Z_]+$/.test(name)))
      continue;
    if (OTHER_KIND.test(name)) continue;
    // The key of a table ({'model-a': {in: 4, out: 20}}) is a price list, not a choice.
    if (/^\s*:/.test(text.slice(at + m[0].length, at + m[0].length + 20)) && /[{,]\s*$/.test(whole)) continue;
    const base = baseFor(clients, text, at);
    let provider: Provider = viaCall ?? family ?? 'openai-compatible';
    if (provider === 'openai' && base) provider = 'openai-compatible';
    const service = split?.prefix.slice(0, -1) ?? call ?? '';
    const url = base ?? serviceNamed(service)?.url;
    out.push({
      name,
      provider,
      at,
      line: lineOf(at),
      ...(variable ? { env: variable.env } : {}),
      ...(provider === 'openai-compatible' && url ? { base_url: url } : {}),
      ...(split ? { prefixes: prefixesLike(split, text) } : {}),
    });
  }
  return out;
}

/** An environment variable that names the model with no default in the code, e.g. process.env.CHAT_MODEL. */
export function modelEnvInSource(source: string, path: string): string | null {
  const text = withoutComments(source, path);
  for (const m of text.matchAll(ENV)) {
    const name = m[1] ?? m[2] ?? m[3];
    if (name && /(^|_)MODEL(_|$)/.test(name) && !/EMBED|IMAGE|TTS/.test(name)) return name;
  }
  return null;
}

export interface PickedModel {
  provider: Provider;
  name: string;
  /** Where it answers, when the name says so. */
  base_url?: string;
}

/** Open models that carry the name of a company whose own service does not run them. */
const OPEN = /(^|\/)(gpt-oss|gemma)/i;

/**
 * A model named on the command line: `provider/name`, `service/name` (groq/…, openrouter/…, ollama/…), or a bare name
 * whose family says where it runs. Null when nothing says so. `base`: where the app's own model answers.
 */
export function parseModelArg(arg: string, configured: Provider, base?: string): PickedModel | null {
  const here = serviceAt(base);
  const m = /^([\w-]+)\/(.+)$/.exec(arg);
  const service = m && serviceNamed(m[1] as string);
  // A router's own names carry the company: 'anthropic/claude-…' is a model of the router.
  if (m && here?.many)
    return {
      provider: 'openai-compatible',
      name: service?.url === here.url ? (m[2] as string) : arg,
      base_url: here.url,
    };
  if (m && !(here && OPEN.test(arg))) {
    if (/^(anthropic|openai|google|openai-compatible|fixture)$/.test(m[1] as string))
      return { provider: m[1] as Provider, name: m[2] as string };
    if (service) return { provider: 'openai-compatible', name: m[2] as string, base_url: service.url };
  }
  const own = providerOf(arg);
  if (configured === 'openai-compatible') {
    // A well-known service runs none of the big three's own models. A server of your own may pass them on.
    const elsewhere = here && own && own !== 'openai-compatible' && !OPEN.test(arg);
    return elsewhere ? { provider: own, name: arg } : { provider: configured, name: arg };
  }
  if (own === 'openai-compatible' || OPEN.test(arg))
    return configured === 'fixture' ? { provider: own ?? configured, name: arg } : null;
  // The demo's simulated models are no home for a real one.
  return { provider: own ?? configured, name: arg };
}
