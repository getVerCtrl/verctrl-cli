import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  clean: true,
  // Bundle workspace packages so the published CLI has no unpublished dependencies.
  noExternal: [/^@verctrl\//],
  // Native, optional: loaded at runtime when present (the OS keychain).
  external: ['@napi-rs/keyring'],
  banner: { js: '#!/usr/bin/env node' },
  define: { __VERCTRL_VERSION__: JSON.stringify(pkg.version) },
});
