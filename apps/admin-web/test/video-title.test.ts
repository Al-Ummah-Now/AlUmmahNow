/**
 * Videos list titles and table column widths: the title in the admin's language, never the id;
 * the primary column keeps a minimum width so it never collapses to one letter per line.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatClock } from '@al-ummah/shared-types';
import { MetaLine, cardTable } from '../src/components/content/parts';
import { adminVideoTitle } from '../src/lib/video-title';
import { PRIMARY_MIN_WIDTH, columnDisplayClass, columnWidthClass } from '../src/components/list/DataTable';

describe('adminVideoTitle', () => {
  const id = '55e83716-15ca-4b2e-9d6f-0a1b2c3d4e5f';
  it('prefers the creator title in the admin language', () => {
    const v = { id, title: 'Lesson one', titleLocalized: { en: 'Lesson one', ar: 'الدرس الأول' } };
    assert.equal(adminVideoTitle(v, 'ar'), 'الدرس الأول');
    assert.equal(adminVideoTitle(v, 'en'), 'Lesson one');
  });
  it('falls back to the stored title, then any localized title', () => {
    assert.equal(adminVideoTitle({ id, title: 'Stored', titleLocalized: { en: 'Eng' } }, 'ar'), 'Stored');
    assert.equal(adminVideoTitle({ id, title: '', titleLocalized: { ar: 'عربي' } }, 'en'), 'عربي');
  });
  it('never returns the id (older APIs filled an empty title with it)', () => {
    assert.equal(adminVideoTitle({ id, title: id }, 'en'), null);
    assert.equal(adminVideoTitle({ id, title: '  ' }, 'en'), null);
    assert.equal(adminVideoTitle({ id }, 'ar'), null);
  });
});

describe('DataTable column widths', () => {
  it('the primary column has a minimum width unless it sets its own', () => {
    assert.equal(columnWidthClass({ primary: true }), PRIMARY_MIN_WIDTH);
    assert.equal(columnWidthClass({ primary: true, minWidth: 'md:min-w-[18rem]' }), 'md:min-w-[18rem]');
    assert.equal(columnWidthClass({}), '');
    assert.equal(columnWidthClass({ nowrap: true }), 'md:whitespace-nowrap');
  });
  it('columns wait for the table width (container query), the md breakpoint, or always show', () => {
    assert.equal(columnDisplayClass({ from: '4xl' }, true), 'hidden @4xl:table-cell');
    assert.equal(columnDisplayClass({ wide: true }, true), 'hidden md:table-cell');
    assert.equal(columnDisplayClass({}, true), 'block md:table-cell');
    assert.equal(columnDisplayClass({}, false), '');
    assert.equal(columnDisplayClass({ footer: true }, true), 'flex justify-end md:table-cell');
    assert.equal(columnDisplayClass({ footer: true }, false), '');
  });
  it('the Videos list sets a wider title column and keeps short columns on one line, and shows no ids', () => {
    const src = readFileSync(new URL('../src/app/(protected)/videos/VideosList.tsx', import.meta.url), 'utf8');
    assert.match(src, /minWidth: 'md:min-w-\[18rem\]'/);
    assert.match(src, /clamp-fade-2/);
    assert.doesNotMatch(src, /MonoId/);
    assert.doesNotMatch(src, /v\.title \|\| v\.id/);
  });
  it('a title fades at the end of its own text in either UI: the element that fades has dir="auto"', () => {
    const src = readFileSync(new URL('../src/app/(protected)/videos/VideosList.tsx', import.meta.url), 'utf8');
    const cell = src.match(/<span[^\n]*clamp-fade-2[^\n]*data-testid="video-title">[^\n]*/)?.[0] ?? '';
    assert.match(cell, /^<span dir="auto" /);
    // dir="auto" skips text inside <bdi>, so the title sits in the element itself
    assert.match(cell, />\{titleOf\(v\)\}<\/span>/);
    const css = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');
    const util = css.slice(css.indexOf('@utility clamp-fade-2'), css.indexOf('@layer base'));
    assert.match(util, /mask-image: linear-gradient\(black 0 0\), linear-gradient\(to right,/);
    assert.match(util, /&:dir\(rtl\) \{[^}]*mask-image: linear-gradient\(black 0 0\), linear-gradient\(to left,/);
  });
  it('the shared clamp never uses -webkit-line-clamp with an ellipsis (WebKit bidi crash pattern)', () => {
    const css = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');
    const util = css.slice(css.indexOf('@utility clamp-fade-2'), css.indexOf('@layer base'));
    assert.ok(util.includes('mask-image'));
    assert.doesNotMatch(util, /line-clamp|text-overflow/);
  });
});

// tsx compiles the components' JSX in classic mode: they read the global React
(globalThis as unknown as { React: unknown }).React = React;

describe('phone card meta lines and numbers', () => {
  it('isolates every part so an Arabic name never reorders a number or a date, and skips empty parts', () => {
    const html = renderToStaticMarkup(React.createElement(MetaLine as never, { locale: 'ar', parts: ['قناة الدروس', null, '١٢٨٤٠ مشاهدة', '', false] } as never));
    const parts = html.match(/<span class="relative min-w-0 ps-\[1em\]"><span aria-hidden="true" data-meta-sep="ar" class="absolute start-0 w-\[1em\] text-start">،<\/span><bdi>([^<]*)<\/bdi><\/span>/g) ?? [];
    assert.deepEqual(parts.map((p) => p.replace(/.*<bdi>|<\/bdi>.*/g, '')), ['قناة الدروس', '١٢٨٤٠ مشاهدة']);
  });
  it('Arabic takes the Arabic comma, never a dot that reads as zero next to Arabic digits; English keeps «•»', () => {
    const ar = renderToStaticMarkup(React.createElement(MetaLine as never, { locale: 'ar', parts: ['١٢ ألف مشاهدة', '٣ تعليقات'] } as never));
    assert.doesNotMatch(ar, /[•·]/);
    assert.equal((ar.match(/>،</g) ?? []).length, 2);
    const en = renderToStaticMarkup(React.createElement(MetaLine as never, { locale: 'en', parts: ['12K views', '3 comments'] } as never));
    assert.equal((en.match(/data-meta-sep="en" class="absolute start-0 w-\[1em\] text-center">•</g) ?? []).length, 2);
    assert.doesNotMatch(en, /،/);
  });
  it('a wrapped line never leaves a separator dangling: each separator sits in a gutter the clipped line cuts off at a line edge', () => {
    const html = renderToStaticMarkup(React.createElement(MetaLine as never, { locale: 'en', parts: ['a', 'b'] } as never));
    assert.match(html, /^<span class="[^"]*"><span class="block overflow-hidden"><span class="flex flex-wrap -ms-\[1em\]">/);
    assert.doesNotMatch(html, / • /);
  });
  it('durations are ٠–٩ in Arabic through the shared formatter', () => {
    assert.equal(formatClock('ar', 3725), '١:٠٢:٠٥');
    assert.equal(formatClock('en', 3725), '1:02:05');
    assert.doesNotMatch(readFileSync(new URL('../src/app/(protected)/videos/VideosList.tsx', import.meta.url), 'utf8'), /padStart\(2/);
  });
  it('raw list tables become cards on a phone with the actions cell as an end-aligned footer', () => {
    assert.match(cardTable.actions, /flex justify-end/);
    assert.match(cardTable.actions, /md:table-cell/);
    for (const page of ['comments', 'community', 'playlists']) {
      const src = readFileSync(new URL(`../src/app/(protected)/${page}/page.tsx`, import.meta.url), 'utf8');
      assert.match(src, /className=\{cardTable\.actions\}/, page);
      assert.match(src, /<MetaLine/, page);
    }
  });
});

describe('saved views tab strip', () => {
  it('is one row with the rest under More: never wrapped, scrolled sideways or cut', () => {
    const src = readFileSync(new URL('../src/components/list/SavedViews.tsx', import.meta.url), 'utf8');
    assert.match(src, /<PriorityTabs/);
    assert.match(src, /whitespace-nowrap/);
    assert.doesNotMatch(src, /flex-wrap|overflow-x-auto|min-w-max/);
  });

  it('More opens its menu under itself, also on a phone (a header menu is a sheet there)', () => {
    const src = readFileSync(new URL('../src/components/PriorityTabs.tsx', import.meta.url), 'utf8');
    assert.match(src, /className="aun-menu" style=\{\{ position: 'absolute', insetInlineStart: 'auto', insetInlineEnd: 0, insetBlockStart: 'calc\(100% \+ 4px\)'/);
  });

  it('every list\'s strip of views is the same one', () => {
    for (const page of ['category-suggestions', 'deleted', 'imports/[id]', 'operations/jobs', 'moderation/review', 'media/stale-uploads', 'approvals', 'tier-requests']) {
      assert.match(readFileSync(new URL(`../src/app/(protected)/${page}/page.tsx`, import.meta.url), 'utf8'), /<PriorityTabs/, page);
    }
  });
});
