import { createHash } from 'node:crypto';
import { stringify } from 'yaml';

/** Recursively sorts object keys and drops undefined values, so equal data has equal bytes. */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  }
  return value;
}

/** Canonical YAML: sorted keys, block style, no comments, LF line endings, one trailing newline. */
export function canonicalYaml(value: unknown): string {
  return stringify(canonicalize(value), {
    lineWidth: 0,
    indent: 2,
    sortMapEntries: true,
    aliasDuplicateObjects: false,
  });
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** `sha256:<hex>` of the canonical form of any value. */
export function hashValue(value: unknown): string {
  return `sha256:${sha256Hex(canonicalYaml(value))}`;
}

/** `sha256:<hex>` of raw bytes, after normalising line endings and trailing whitespace for text. */
export function hashText(text: string): string {
  const normalised = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n*$/, '\n');
  return `sha256:${sha256Hex(normalised)}`;
}

export function hashBytes(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`;
}

/** Short hash shown in UIs: the first 5 characters of the hex digest (SPEC section 7). */
export function shortHash(hash: string): string {
  const hex = hash.startsWith('sha256:') ? hash.slice('sha256:'.length) : hash;
  return hex.slice(0, 5);
}
