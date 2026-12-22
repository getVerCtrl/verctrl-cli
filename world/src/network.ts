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

export function installNetworkPolicy(allowed: {
  hosts: string[];
  urls?: string[];
  localhost?: boolean;
}): () => void {
  const original = globalThis.fetch;
  const hosts = new Set(allowed.hosts.map((h) => h.toLowerCase()));
  const prefixes = (allowed.urls ?? []).map((u) => u.replace(/\/+$/, ''));
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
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
  return () => {
    globalThis.fetch = original;
  };
}
