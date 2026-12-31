import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipOf, largestInputs, LIMITS, problems, sourceMapBytes, START_LIMITS, wrappedModules } from '../check-worker-size.ts';

const MIB = 1024 * 1024;

test('reads the gzip size wrangler prints', () => {
  assert.equal(gzipOf('Total Upload: 40671.36 KiB / gzip: 8286.20 KiB\n--dry-run: exiting now.'), Math.round(8286.2 * 1024));
  assert.equal(gzipOf('Total Upload: 40.10 MiB / gzip: 8.00 MiB'), 8 * MIB);
  assert.throws(() => gzipOf('Uploaded'), /did its output change/);
});

test('the build that could not be deployed fails, by its source maps', () => {
  const found = problems('admin-web', { sourceMaps: 64579 * 1024, gzip: 8286 * 1024 });
  assert.equal(found.length, 1);
  assert.match(found[0]!, /source maps are 63\.1 MiB, over our 55\.0 MiB \(Cloudflare refuses the deploy at 60\.0 MiB\)/);
});

test('both limits are reported, and a Worker at a limit still passes', () => {
  const { sourceMaps, gzip } = LIMITS;
  assert.deepEqual(problems('web', { sourceMaps: sourceMaps.fail, gzip: gzip.fail }), []);
  assert.equal(problems('web', { sourceMaps: sourceMaps.fail + 1, gzip: gzip.fail + 1 }).length, 2);
  assert.ok(sourceMaps.fail < sourceMaps.cloudflare && gzip.fail < gzip.cloudflare);
});

test('adds up the maps in every folder, and only the maps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-size-test-'));
  try {
    mkdirSync(join(dir, 'chunks'));
    writeFileSync(join(dir, 'worker.js'), 'x'.repeat(50));
    writeFileSync(join(dir, 'worker.js.map'), 'x'.repeat(7));
    writeFileSync(join(dir, 'chunks/a.js.map'), 'x'.repeat(5));
    assert.equal(sourceMapBytes(dir), 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finds our modules that import() wrapped in functions, not those of libraries', () => {
  const code = [
    'var init_utils = __esm({\n  "../../node_modules/.pnpm/unenv@2/node_modules/unenv/dist/utils.mjs"() {',
    'var init_fake = __esm({\n  "src/lib/billing/fake.ts"() {',
    'var init_format = __esm({\n  "../../packages/shared-types/dist/locale-format.js"() {',
  ].join('\n');
  assert.deepEqual(wrappedModules(code), ['src/lib/billing/fake.ts', '../../packages/shared-types/dist/locale-format.js']);
  assert.deepEqual(wrappedModules('// src/lib/billing/fake.ts\nvar FAKE = 1;'), []);
});

test('the API has a limit of its own and no wrapped modules, for a quick start', () => {
  const size = { sourceMaps: 1, gzip: START_LIMITS['api-videos']!.gzip };
  assert.deepEqual(problems('api-videos', { ...size, wrapped: [] }), []);
  assert.match(problems('api-videos', { ...size, gzip: size.gzip + 1 })[0]!, /set for a quick start/);
  assert.match(problems('api-videos', { ...size, wrapped: ['src/a.ts'] })[0]!, /1 of our modules are wrapped.*src\/a\.ts/);
  assert.deepEqual(problems('web', { ...size, gzip: size.gzip + 1, wrapped: ['src/a.ts'] }), []);
});

test('names the largest inputs, largest first', () => {
  const inputs = { '../../apps/admin-web/.next/server/chunks/a.js': { bytesInOutput: 5 }, 'x/node_modules/next/b.js': { bytesInOutput: 9 } };
  assert.deepEqual(largestInputs({ outputs: { 'handler.mjs': { bytes: 14, inputs } } }), [
    { name: 'node_modules/next/b.js', bytes: 9 },
    { name: '.next/server/chunks/a.js', bytes: 5 },
  ]);
});

test('both sites are measured on every pull request, right after their build', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  for (const app of ['web', 'admin-web']) {
    const at = workflow.indexOf(`scripts/ci/check-worker-size.ts apps/${app}\n`);
    assert.ok(at > workflow.indexOf(`cd apps/${app} && pnpm opennextjs-cloudflare build`), app);
    const step = workflow.slice(workflow.lastIndexOf('- name:', at), at);
    assert.doesNotMatch(step, /\bif:/, `${app}: the check has no condition`);
  }
});
