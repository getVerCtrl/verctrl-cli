/**
 * Services that run many companies' models behind an OpenAI-compatible endpoint: where each one answers, the variable
 * its key is usually kept in, and the names people write for it. Addresses checked 2026-12-27 (docs/DECISIONS.md D119).
 * `many`: a router, whose model names carry the company in front ('anthropic/claude-…').
 */
export interface Service {
  url: string;
  key?: string;
  also?: string[];
  many?: boolean;
}

export const SERVICES: Record<string, Service> = {
  openrouter: { url: 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY', many: true },
  vercel: {
    url: 'https://ai-gateway.vercel.sh/v1',
    key: 'AI_GATEWAY_API_KEY',
    also: ['gateway'],
    many: true,
  },
  groq: { url: 'https://api.groq.com/openai/v1', key: 'GROQ_API_KEY' },
  mistral: { url: 'https://api.mistral.ai/v1', key: 'MISTRAL_API_KEY', also: ['mistralai'] },
  deepseek: { url: 'https://api.deepseek.com', key: 'DEEPSEEK_API_KEY' },
  xai: { url: 'https://api.x.ai/v1', key: 'XAI_API_KEY', also: ['grok', 'x-ai'] },
  together: {
    url: 'https://api.together.xyz/v1',
    key: 'TOGETHER_API_KEY',
    also: ['togetherai', 'together_ai'],
  },
  fireworks: {
    url: 'https://api.fireworks.ai/inference/v1',
    key: 'FIREWORKS_API_KEY',
    also: ['fireworks_ai'],
  },
  cerebras: { url: 'https://api.cerebras.ai/v1', key: 'CEREBRAS_API_KEY' },
  perplexity: { url: 'https://api.perplexity.ai', key: 'PERPLEXITY_API_KEY' },
  cohere: { url: 'https://api.cohere.ai/compatibility/v1', key: 'COHERE_API_KEY' },
  moonshot: { url: 'https://api.moonshot.ai/v1', key: 'MOONSHOT_API_KEY', also: ['moonshotai', 'kimi'] },
  huggingface: { url: 'https://router.huggingface.co/v1', key: 'HF_TOKEN', also: ['hf'] },
  nvidia: { url: 'https://integrate.api.nvidia.com/v1', key: 'NVIDIA_API_KEY', also: ['nvidia_nim'] },
  dashscope: {
    url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    key: 'DASHSCOPE_API_KEY',
    also: ['alibaba'],
  },
  zai: { url: 'https://api.z.ai/api/paas/v4', key: 'ZAI_API_KEY', also: ['z-ai', 'zhipuai'] },
  ollama: { url: 'http://localhost:11434/v1' },
  lmstudio: { url: 'http://localhost:1234/v1', also: ['lm_studio'] },
};

const hostname = (url: string | undefined) => (url && URL.canParse(url) ? new URL(url).hostname : '');

/** The service somebody means by `groq`, `together_ai`, `x-ai`… */
export function serviceNamed(name: string): Service | undefined {
  const n = name.toLowerCase();
  return Object.entries(SERVICES).find(([k, s]) => k === n || s.also?.includes(n))?.[1];
}

/** The hosted service that answers at this address. This machine is nobody's service. */
export function serviceAt(url: string | undefined): Service | undefined {
  const host = hostname(url);
  return host ? Object.values(SERVICES).find((s) => s.key && hostname(s.url) === host) : undefined;
}

/** Services with an OpenAI-compatible endpoint keep their key under their own name. */
export const KEY_BY_HOST: Record<string, string> = Object.fromEntries(
  Object.values(SERVICES).flatMap((s) => (s.key ? [[hostname(s.url), s.key]] : [])),
);

const AZURE = /\.(openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com)$/;
export const isAzure = (url: string | undefined) => AZURE.test(hostname(url));

/** The variable that holds the key for an address, when verCtrl knows it. */
export function keyNameFor(url: string | undefined): string | undefined {
  return serviceAt(url)?.key ?? (isAzure(url) ? 'AZURE_OPENAI_API_KEY' : undefined);
}
