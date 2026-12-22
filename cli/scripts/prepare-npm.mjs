#!/usr/bin/env node
// Writes the folder that is published to npm as `verctrl`: the bundled CLI, its README and licence, and a
// package.json without the workspace-only fields. It publishes nothing. Build first (`pnpm build`).
//
//   node scripts/prepare-npm.mjs [out-dir] [--tag v0.1.0]
//
// --tag fails when the release tag does not match the version in package.json.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const tagAt = argv.indexOf('--tag');
const tag = tagAt >= 0 ? argv[tagAt + 1] : null;
const outArg = argv.find((a, i) => !a.startsWith('--') && (tagAt < 0 || i !== tagAt + 1));
const out = resolve(outArg ?? join(cli, 'npm'));

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const pkg = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'));
if (tagAt >= 0 && tag !== `v${pkg.version}`)
  fail(`The tag ${tag} does not match version ${pkg.version} in package.json.`);

const dist = join(cli, 'dist');
if (!existsSync(join(dist, 'cli.js'))) fail('dist/cli.js is missing: run `pnpm build` first.');
const code = readdirSync(dist)
  .map((f) => readFileSync(join(dist, f), 'utf8'))
  .join('\n');
if (!code.includes(`"${pkg.version}"`)) fail(`dist/ was not built from version ${pkg.version}.`);
if (/(from|import\()\s*["']@verctrl\//.test(code)) fail('dist/ imports a package that is not on npm.');

const { devDependencies: _dev, scripts: _scripts, private: _private, ...published } = pkg;
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(dist, join(out, 'dist'), { recursive: true });
for (const f of ['README.md', 'LICENSE']) cpSync(join(cli, f), join(out, f));
writeFileSync(join(out, 'package.json'), `${JSON.stringify(published, null, 2)}\n`);
console.log(`verctrl ${pkg.version} is ready to publish from ${out}`);
