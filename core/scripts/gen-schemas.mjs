// Writes oss/core/schemas/*.schema.json from the zod schemas. Run after changing a schema.
import { writeFileSync } from 'node:fs';
import { jsonSchemas } from '../dist/index.js';

for (const [name, schema] of Object.entries(jsonSchemas())) {
  writeFileSync(
    new URL(`../schemas/${name}.schema.json`, import.meta.url),
    `${JSON.stringify(schema, null, 2)}\n`,
  );
}
console.log('schemas written');
