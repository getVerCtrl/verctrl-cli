import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Content-addressed store for model responses. Local disk in the CLI, object storage in the cloud. */
export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export function fsCache(dir: string): CacheStore {
  const path = (key: string) => join(dir, key.slice(0, 2), `${key}.json`);
  return {
    async get(key) {
      try {
        return await readFile(path(key), 'utf8');
      } catch {
        return null;
      }
    },
    async set(key, value) {
      const p = path(key);
      await mkdir(dirname(p), { recursive: true });
      const tmp = `${p}.${process.pid}.tmp`;
      await writeFile(tmp, value);
      await rename(tmp, p);
    },
  };
}

export function memoryCache(): CacheStore & { size(): number } {
  const m = new Map<string, string>();
  return {
    size: () => m.size,
    async get(k) {
      return m.get(k) ?? null;
    },
    async set(k, v) {
      m.set(k, v);
    },
  };
}
