import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { browserFiles, LIMITS, measure, problems, serverFiles, type PageSize } from '../check-page-size.ts';

const manifest = (page: string, chunks: string[]) =>
  `globalThis.__RSC_MANIFEST=globalThis.__RSC_MANIFEST||{};globalThis.__RSC_MANIFEST[${JSON.stringify(page)}]=${JSON.stringify({ clientModules: { a: { id: 1, chunks }, b: { id: 2, chunks: chunks.slice(0, 2) } } })};`;

test('reads the scripts of a page once each, with their real file names', () => {
  assert.deepEqual(browserFiles(manifest('/[locale]/page', ['7', '/_next/static/chunks/7.js?dpl=abc-1', '8', 'static/chunks/app/%5Blocale%5D/page.js'])), ['static/chunks/7.js', 'static/chunks/app/[locale]/page.js']);
  assert.throws(() => browserFiles('globalThis.x=1'), /did the output of Next change/);
});

test('reads the server files of a Turbopack entry', () => {
  const entry = 'var R=require("../../chunks/ssr/[turbopack]_runtime.js")("server/app/a/page.js")\nR.c("server/chunks/ssr/a_1.js")\nR.c("server/chunks/ssr/b.js")\nR.m(1)';
  assert.deepEqual(serverFiles(entry), ['server/chunks/ssr/[turbopack]_runtime.js', 'server/chunks/ssr/a_1.js', 'server/chunks/ssr/b.js']);
  assert.throws(() => serverFiles('something else'), /did the output of Next change/);
});

test('reads the server chunks of an entry, also when the minifier shortened a number', () => {
  assert.deepEqual(serverFiles('t.X(0,[1],()=>1);var r=t.X(0,[12,6e3, 7],()=>t(5));'), ['server/chunks/12.js', 'server/chunks/6000.js', 'server/chunks/7.js']);
  assert.deepEqual(serverFiles('t.X(void 0,[3],()=>1)'), ['server/chunks/3.js']);
  assert.throws(() => serverFiles('nothing'), /did the output of Next change/);
});

test('adds up a page: shared scripts once, a missing file is an error and not a zero', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-size-test-'));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  try {
    put('build-manifest.json', JSON.stringify({ rootMainFiles: ['static/chunks/main.js'] }));
    put('static/chunks/main.js', 'main'.repeat(500));
    put('static/chunks/7.js', 'seven'.repeat(500));
    const entry = 't.X(0,[12],()=>1)';
    put('server/app/[locale]/page.js', entry);
    put('server/chunks/12.js', 'x'.repeat(2048));
    put('server/app/[locale]/page_client-reference-manifest.js', manifest('/[locale]/page', ['7', 'static/chunks/7.js', '1', 'static/chunks/main.js']));
    const size = measure(dir).get('[locale]/page')!;
    assert.equal(size.browser, (gzipSync('main'.repeat(500)).length + gzipSync('seven'.repeat(500)).length) / 1024);
    assert.equal(size.server, (entry.length + 2048) / 1024);
    rmSync(join(dir, 'server/chunks/12.js'));
    assert.throws(() => measure(dir), /12\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a page is held to its own limit, any other to the shared one, and a lost page is told', () => {
  const limits = { 'home/page': { browser: 10, server: 100 }, 'gone/page': { browser: 1, server: 1 }, '*': { browser: 50, server: 500 } };
  const pages = new Map<string, PageSize>([['home/page', { browser: 11, server: 100 }], ['other/page', { browser: 50, server: 501 }]]);
  assert.deepEqual(problems(pages, limits), [
    'gone/page: no such page any more. Take its limit out of scripts/ci/check-page-size.ts, or give it the new path.',
    'home/page: a browser loads 11 KB of JavaScript (gzipped), over our 10 KB.',
    'other/page: the server loads 501 KB of code, over our 500 KB.',
  ]);
});

test('both sites are measured on every pull request, right after their build', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  for (const app of Object.keys(LIMITS)) {
    const at = workflow.indexOf(`scripts/ci/check-page-size.ts apps/${app}\n`);
    assert.ok(at > workflow.indexOf(`cd apps/${app} && pnpm opennextjs-cloudflare build`), app);
    assert.doesNotMatch(workflow.slice(workflow.lastIndexOf('- name:', at), at), /\bif:/, `${app}: the check has no condition`);
  }
});

test("a site's build cache is not reused as it is after a change in one of our package.json files", () => {
  const dir = new URL('../../../.github/workflows/', import.meta.url);
  const keys = readdirSync(dir).flatMap((name) => readFileSync(new URL(name, dir), 'utf8').split('\n').filter((line) => /^\s*key: .*-next-/.test(line)).map((line) => `${name}: ${line.trim()}`));
  assert.ok(keys.length >= 5, 'the cache keys are found');
  assert.deepEqual(keys.filter((key) => !key.includes("'packages/*/package.json'")), []);
  assert.match(readFileSync(new URL('../../../apps/web/next.config.ts', import.meta.url), 'utf8'), /packages\/\$\{name\}\/package\.json[\s\S]*cache\.version = .*cacheInputsHash\(\)/);
});
