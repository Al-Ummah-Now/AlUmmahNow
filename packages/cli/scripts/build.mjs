/**
 * Bundles the command line into one file, dist/aun.mjs (Node 22+), with the workspace packages
 * inlined, so npm, Homebrew and the GitHub release ship a single script with no dependencies.
 */
import { build } from 'esbuild';
import { chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(root, 'dist/aun.mjs');
const { version } = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(resolve(root, 'package.json'), 'utf8')));

await build({
	entryPoints: [resolve(root, 'src/bin.ts')],
	outfile,
	bundle: true,
	platform: 'node',
	target: 'node22',
	format: 'esm',
	banner: { js: '#!/usr/bin/env node\nimport { createRequire as __aunRequire } from "node:module"; const require = __aunRequire(import.meta.url);' },
	define: { __AUN_VERSION__: JSON.stringify(version) },
	legalComments: 'none',
	logLevel: 'warning',
});
chmodSync(outfile, 0o755);
