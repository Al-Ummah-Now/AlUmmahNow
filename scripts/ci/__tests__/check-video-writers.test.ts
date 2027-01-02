import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { boundApps, check } from '../check-video-writers.ts';

function repo(files: Record<string, string>, run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'video-writers-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const BINDS = '{ "r2_buckets": [{ "binding": "videos", "bucket_name": "videos" }] }';
const OTHER = '{ "r2_buckets": [{ "binding": "scheduled", "bucket_name": "scheduled-videos" }] }';

test('every Worker of this repo that binds the videos bucket is wrapped, or says why not', () => {
  assert.deepEqual(check(process.cwd()), []);
  assert.ok(boundApps(process.cwd()).includes('processor'));
});

test('a new Worker with the bucket has to be added', () => {
  repo({ 'apps/new/wrangler.jsonc': BINDS, 'apps/other/wrangler.jsonc': OTHER }, (root) => {
    const problems = check(root, {});
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /apps\/new binds the videos bucket/);
  });
});

test('also when only its QA config binds it', () => {
  repo({ 'apps/new/wrangler.qa.jsonc': BINDS.replace('"videos" }', '"videos-qa" }') }, (root) => assert.deepEqual(boundApps(root), ['new']));
});

test('a handler that no longer wraps its env fails, however the line is broken', () => {
  const workers = { a: { wraps: [{ file: 'apps/a/src/index.ts', what: 'crons', has: 'scheduled(env) { env = indexedEnv(env);' }] } };
  repo({ 'apps/a/wrangler.jsonc': BINDS, 'apps/a/src/index.ts': 'scheduled(env) {\n\tenv = indexedEnv(env);' }, (root) => assert.deepEqual(check(root, workers), []));
  repo({ 'apps/a/wrangler.jsonc': BINDS, 'apps/a/src/index.ts': 'scheduled(env) {\n\trun(env);' }, (root) => assert.match(check(root, workers)[0]!, /crons no longer go through/));
});

test('an unwrapped Worker writes from the named files only', () => {
  const workers = { a: { binding: 'VIDEOS', writes: ['apps/a/src/known.ts'], why: 'Because.' } };
  const files = { 'apps/a/wrangler.jsonc': BINDS, 'apps/a/src/known.ts': 'env.VIDEOS.put(id, body)', 'apps/a/src/reads.ts': 'env.VIDEOS.get(id); map.delete(id)' };
  repo(files, (root) => assert.deepEqual(check(root, workers), []));
  repo({ ...files, 'apps/a/src/new.ts': 'const bucket = env.VIDEOS; bucket.put(id, body)' }, (root) => assert.match(check(root, workers)[0]!, /new\.ts may write .* Because\./));
});

test('a Worker that gave the bucket up is taken out', () => {
  repo({ 'apps/a/wrangler.jsonc': OTHER }, (root) => assert.match(check(root, { a: { wraps: [] } })[0]!, /no longer binds/));
});
