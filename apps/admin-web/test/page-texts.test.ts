/**
 * A section of PAGE_TEXTS is not in the browser's files, so each page whose client components use it hands it over
 * (src/i18n/PageTexts.tsx). One that forgot would show the names of the texts, and only in a build.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { dictionaries } from '../src/i18n/dictionaries';
import { I18nDefaults, I18nProvider, OwnTexts, useLanguage } from '../src/i18n/I18nProvider';
import { PAGE_TEXTS } from '../src/i18n/page-texts';

const SRC = path.join(__dirname, '../src');
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => /\.tsx?$/.test(file));
const text = new Map(sources.map((file) => [file, readFileSync(path.join(SRC, file), 'utf8')]));
const isClient = (file: string) => /^(?:\s|\/\*[\s\S]*?\*\/|\/\/.*)*['"]use client['"]/.test(text.get(file)!);
/** The files of ours that one imports, but for types */
const imports = (file: string) => [...text.get(file)!.matchAll(/(?:^|\n)\s*(?:import|export)\s(?!type\s)[^;]*?from\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/g)].flatMap(([, from, lazy]) => {
  const name = from ?? lazy!;
  const base = name.startsWith('@/') ? name.slice(2) : name.startsWith('.') ? path.join(path.dirname(file), name) : null;
  return base === null ? [] : [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].filter((f) => text.has(f)).slice(0, 1);
});
/** What a browser gets of a page: its client components, and all that those import */
function inBrowser(page: string): Set<string> {
  const seen = new Set<string>();
  const out = new Set<string>();
  const go = (file: string, client: boolean) => {
    const here = client || isClient(file);
    if (here ? out.has(file) : seen.has(file)) return;
    (here ? out : seen).add(file);
    for (const next of imports(file)) if (!next.startsWith('i18n/messages/')) go(next, here);
  };
  go(page, false);
  return out;
}

test('a page that uses the texts of a section in the browser hands them over', () => {
  const pages = sources.filter((file) => /^app\/.*(?:page|layout|error|not-found|loading)\.tsx$|^app\/[a-z-]+\.tsx$/.test(file)).sort();
  const users: Record<string, string[]> = {};
  for (const page of pages) {
    const browser = [...inBrowser(page)];
    for (const section of Object.keys(PAGE_TEXTS)) {
      if (!browser.some((file) => new RegExp(`['"\`]${section}\\.`).test(text.get(file)!))) continue;
      (users[section] ??= []).push(page);
      assert.match(text.get(page)!, new RegExp(`<PageTexts of="${section}">`), `${page} uses the texts of ${section} in the browser`);
    }
  }
  assert.deepEqual(users, {
    blurWomen: ['app/(protected)/moderation/review/women/[id]/page.tsx', 'app/(protected)/moderation/review/women/page.tsx'],
    jobsDash: ['app/(protected)/operations/jobs/page.tsx'],
  }, 'the walk finds the pages that use them');
});

test("its files are there, and the browser's build takes none of them", () => {
  const config = readFileSync(path.join(SRC, '../next.config.ts'), 'utf8');
  assert.match(config, /\{ browser: '\.\/src\/i18n\/messages\/none\.ts', default: `\.\/src\/i18n\/messages\/\$\{file\}\.\$\{locale\}\.ts` \}/);
  for (const [section, file] of Object.entries(PAGE_TEXTS)) for (const locale of ['en', 'ar'] as const) {
    assert.ok(existsSync(path.join(SRC, `i18n/messages/${file}.${locale}.ts`)));
    // By the name that the build swaps: a relative one would bring the texts back
    assert.ok(text.get(`i18n/messages/${locale}.ts`)!.includes(`import ${section} from '@/i18n/messages/${file}.${locale}';`), `${section} in ${locale}.ts`);
    assert.ok(Object.keys(dictionaries[locale][section as keyof typeof PAGE_TEXTS]).length > 5, 'everybody else has them as before');
  }
});

test('texts that were handed over are read below it, with the values of the page; the others stay', () => {
  const Show = () => {
    const { t } = useLanguage();
    return React.createElement('p', null, [t('blurWomen.title'), t('jobsDash.title'), t('common.save')].join('|'));
  };
  const own = { ...dictionaries.ar.blurWomen, title: 'عنوان {restoreDays}' };
  const html = renderToStaticMarkup(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale: 'ar', theme: null },
    React.createElement(I18nDefaults as unknown as React.FC<Record<string, unknown>>, { defaults: { restoreDays: 7, errorDays: 3 } },
      React.createElement(OwnTexts as unknown as React.FC<Record<string, unknown>>, { texts: { blurWomen: own } }, React.createElement(Show)))));
  assert.equal(html, `<p>عنوان ٧|${dictionaries.ar.jobsDash.title}|${dictionaries.ar.common.save}</p>`);
});
