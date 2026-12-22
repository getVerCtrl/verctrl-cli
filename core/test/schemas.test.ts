import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { jsonSchemas } from '../src/index.js';

describe('published JSON Schemas', () => {
  it.each(Object.entries(jsonSchemas()))(
    '%s is up to date (run node scripts/gen-schemas.mjs)',
    (name, schema) => {
      const onDisk = JSON.parse(
        readFileSync(new URL(`../schemas/${name}.schema.json`, import.meta.url), 'utf8'),
      ) as unknown;
      expect(onDisk).toEqual(JSON.parse(JSON.stringify(schema)));
    },
  );
});
