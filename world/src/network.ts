import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Default-deny network for a run (SPEC section 10): only model providers and declared sandbox URLs.
 * Wraps global fetch, which every provider SDK and the sandbox twin use.
 */
export class NetworkDeniedError extends Error {
  constructor(url: string) {
    super(
      `network access to ${url} is denied during a rehearsal (allowed: model providers and declared sandboxes)`,
    );
  }
}

export interface NetworkPolicy {
  hosts: string[];
  urls?: string[];
  localhost?: boolean;
}

/** One policy for the whole process, until the returned function restores it: for the CLI, one run at a time. */
export function installNetworkPolicy(allowed: NetworkPolicy): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = guard(original, allowed);
  return () => {
    globalThis.fetch = original;
  };
}

const scoped = new AsyncLocalStorage<NetworkPolicy>();
let scopedFetch: typeof fetch | null = null;

/**
 * The same policy for one piece of work only: work running beside it in the same process (another
 * organisation's run, a webhook, Slack) keeps its own rules.
 */
export function withNetworkPolicy<T>(allowed: NetworkPolicy, work: () => Promise<T>): Promise<T> {
  if (globalThis.fetch !== scopedFetch) {
    const original = globalThis.fetch;
    scopedFetch = ((input, init) => {
      const policy = scoped.getStore();
      return (policy ? guard(original, policy) : original)(input, init);
    }) as typeof fetch;
    globalThis.fetch = scopedFetch;
  }
  return scoped.run(allowed, work);
}

function guard(original: typeof fetch, allowed: NetworkPolicy): typeof fetch {
  const hosts = new Set(allowed.hosts.map((h) => h.toLowerCase()));
  const prefixes = (allowed.urls ?? []).map((u) => u.replace(/\/+$/, ''));
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(url);
    const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
    const ok =
      hosts.has(u.hostname.toLowerCase()) ||
      prefixes.some((p) => url.startsWith(p)) ||
      (local && allowed.localhost === true);
    if (!ok) throw new NetworkDeniedError(url);
    return original(input, init);
  }) as typeof fetch;
}
