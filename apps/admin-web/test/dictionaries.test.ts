/**
 * The admin's texts exist once on the server (src/i18n/dictionaries.server.ts). A second import of the
 * dictionaries puts another copy into the Worker, which once made it too large to deploy.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { dictionaries } from '../src/i18n/dictionaries';
import * as server from '../src/i18n/dictionaries.server';

const SRC = path.join(__dirname, '../src');
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => /\.tsx?$/.test(file));
const read = (file: string) => readFileSync(path.join(SRC, file), 'utf8');

test('only i18n/dictionaries.ts imports the dictionaries themselves', () => {
  const importers = sources.filter((file) => /^import (?!type )[^;]*from '[^']*\/messages\/(en|ar)'|import\('[^']*\/messages\/(en|ar)'\)/m.test(read(file)));
  assert.deepEqual(importers, ['i18n/dictionaries.ts']);
});

test('everything else reads them under the name a build swaps on the server', () => {
  const importers = sources.filter((file) => /['"][^'"]*\/dictionaries(\.server)?['"]\)?/.test(read(file).replace(/\/\*[\s\S]*?\*\//g, '')));
  const direct = importers.filter((file) => !read(file).includes("from '@/i18n/dictionaries'"));
  assert.deepEqual(direct, ['instrumentation.ts']);
  assert.match(readFileSync(path.join(SRC, '../next.config.ts'), 'utf8'), /'@\/i18n\/dictionaries': \{ browser: '\.\/src\/i18n\/dictionaries\.ts', default: '\.\/src\/i18n\/dictionaries\.server\.ts' \}/);
});

test('the server reads the texts register() gave it, and says so when there are none', () => {
  assert.throws(() => server.dictionaries.en, /register\(\) in src\/instrumentation\.ts/);
  server.provideDictionaries(dictionaries);
  assert.equal(server.dictionaries.en.common, dictionaries.en.common);
  assert.equal(server.dictionaries.ar.common, dictionaries.ar.common);
});

test('no dynamic import takes the whole shared-types package into the server', () => {
  const whole = sources.filter((file) => /await import\('@al-ummah\/shared-types'\)|^\s*import\('@al-ummah\/shared-types'\),?$/m.test(read(file)));
  assert.deepEqual(whole, []);
});
