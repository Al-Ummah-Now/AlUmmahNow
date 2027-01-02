import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { boundApps, check } from '../../check-video-writers.ts';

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
const config = (binding: string, bucket: string, more: object = {}) => JSON.stringify({ ...more, r2_buckets: [{ binding, bucket_name: bucket }] }, null, 2);
const BINDS = config('videos', 'videos');
const OTHER = config('scheduled', 'scheduled-videos');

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
  repo({ 'apps/new/wrangler.qa.jsonc': config('videos', 'videos-qa') }, (root) => assert.deepEqual(boundApps(root), ['new']));
});

test('whatever the format of its config', () => {
  repo({ 'apps/new/wrangler.toml': "[[r2_buckets]]\nbinding = 'videos'\nbucket_name = 'videos'\n", 'apps/json/wrangler.json': BINDS }, (root) => assert.deepEqual(boundApps(root), ['json', 'new']));
});

const CONFIG = config('videos', 'videos', { main: 'src/index.ts' });
const wrapped = (classes: string[] = []) => ({ a: { wraps: [{ file: 'apps/a/src/index.ts', what: 'crons', has: 'scheduled(plainEnv) { const env = indexedEnv(plainEnv);' }], classes } });
const entry = (index: string, classes?: string[]) => {
  let problems: string[] = [];
  repo({ 'apps/a/wrangler.jsonc': CONFIG, 'apps/a/src/index.ts': index }, (root) => { problems = check(root, wrapped(classes)); });
  return problems;
};
const handler = (comment: string, runs: string) => `async function scheduled(plainEnv) {\n\tconst env ${comment}= indexedEnv(plainEnv);\n\trun(${runs}); }\n`;
const GOOD = handler('', 'env');

test('a handler that no longer wraps its env fails, however the line is broken', () => {
  assert.deepEqual(entry(GOOD), []);
  assert.match(entry('async function scheduled(plainEnv) {\n\trun(plainEnv); }')[0]!, /crons no longer go through/);
});

test('a wrapper that is only in a comment does not count', () => {
  for (const comment of ['// const env = indexedEnv(plainEnv);', '/* const env = indexedEnv(plainEnv); */', '/** const env = indexedEnv(plainEnv); */']) {
    assert.match(entry(`async function scheduled(plainEnv) { ${comment}\n run(env); }`)[0]!, /crons no longer go through/, comment);
  }
  assert.deepEqual(entry(handler('/* the index follows */ // plainEnv\n', 'env')), [], 'nor does a comment break it');
});

test('a job that gets the env as it came in fails', () => {
  const problems = entry(handler('', 'plainEnv'));
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /uses plainEnv 1 more times/);
});

test('a class the entry file gives to the runtime has to be known', () => {
  for (const more of ['export class Gate extends DurableObject {}', "export { Gate } from './gate';", "export { Inner as Gate } from './gate';", 'export const Gate = withLogging(Inner);']) {
    assert.match(entry(GOOD + more)[0]!, /exports Gate from its entry file/, more);
    assert.deepEqual(entry(GOOD + more, ['Gate']), [], more);
  }
  assert.match(entry(`${GOOD}export * from './gate';`)[0]!, /exports everything of another file/);
  assert.deepEqual(entry(`${GOOD}export const MAX_RETRIES = 3; export function run() {} export type { Gate } from './gate'; export interface Env {}`), []);
});

test('an unwrapped Worker names the bucket in the known places only, whatever it does with it there', () => {
  const workers = { a: { binding: 'VIDEOS', names: { 'apps/a/src/known.ts': 1 }, classes: [], why: 'Because.' } };
  const files = { 'apps/a/wrangler.jsonc': BINDS, 'apps/a/src/known.ts': 'env.VIDEOS.put(id, body) // env.VIDEOS', 'apps/a/src/other.ts': "log('no VIDEOS bucket'); map.delete(id)" };
  repo(files, (root) => assert.deepEqual(check(root, workers), []));
  for (const [name, text] of [
    ['new.ts', 'const store = env.VIDEOS; store.put(id, body)'],
    ['new.js', 'updateJson(env.VIDEOS, id, change)'],
    ['new.ts', 'class Repo { bucket = this.env.VIDEOS }'],
    ['new.ts', "c.env['VIDEOS'].createMultipartUpload(id)"],
    ['new.ts', 'const { VIDEOS: store } = env; store.delete(id)'],
    ['new.ts', 'const { env } = await getCloudflareContext(); env.VIDEOS?.put(id, body)'],
    ['known.ts', 'env.VIDEOS.put(id, body); other(env.VIDEOS)'],
  ] as const) repo({ ...files, [`apps/a/src/${name}`]: text }, (root) => {
    const problems = check(root, workers);
    assert.equal(problems.length, 1, text);
    assert.match(problems[0]!, /names the videos bucket .* Because\./);
  });
});

test('a Worker that gave the bucket up is taken out', () => {
  repo({ 'apps/a/wrangler.jsonc': OTHER }, (root) => assert.match(check(root, { a: { wraps: [], classes: [] } })[0]!, /no longer binds/));
});
