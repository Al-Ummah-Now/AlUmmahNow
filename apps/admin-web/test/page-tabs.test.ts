/**
 * Areas split into sub-pages (owner, 2026-11-30: "pages like delivery should be split to tabs if not more pages"):
 * one tab registry (nav-model SUB_PAGES) drives the tab bar, the breadcrumb and ⌘K; every tab is a real route
 * that loads only its own data, inside an error boundary that keeps the other tabs working; old one-page links
 * still land on the tab that now holds what they pointed at.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { breadcrumbs, currentSubPage, NAV_ITEMS, pageEntries, SUB_PAGES, visibleItems, visibleSubPages, type NavAccess } from '../src/components/shell/nav-model';
import { matchPages } from '../src/components/shell/palette-model';
import { legacyDeliveryTarget } from '../src/app/(protected)/delivery/legacy';
import { COSTS_HASH_TABS } from '../src/app/(protected)/costs/HashRedirect';
import { PAGE_TAB_CLASSES } from '../src/components/PageTabs';
import { PriorityTabs } from '../src/components/PriorityTabs';
import { I18nProvider } from '../src/i18n/I18nProvider';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator, type MessageKey } from '../src/i18n/translate';

(globalThis as { React?: unknown }).React = React;

const moderator: NavAccess = { contact: false, processing: false, errors: false, manageUsers: false, staleUploads: false, media: false, ops: false };
const admin: NavAccess = { contact: true, processing: true, errors: true, manageUsers: true, staleUploads: true, media: true, ops: true, audit: true, settings: true };
const app = (path: string) => new URL(`../src/app/(protected)${path}`, import.meta.url);
const read = (path: string) => readFileSync(app(path), 'utf8');

describe('the tab registry', () => {
  it('splits Delivery, Operations, Costs and Newsletter; each area keeps one sidebar entry', () => {
    assert.deepEqual(Object.keys(SUB_PAGES).sort(), ['/costs', '/delivery', '/newsletter', '/operations']);
    for (const [area, pages] of Object.entries(SUB_PAGES)) {
      assert.equal(NAV_ITEMS.filter((i) => i.href === area).length, 1, `${area} is one sidebar entry`);
      assert.equal(pages[0].href, area, `${area}: the first tab is the area's own page`);
      for (const p of pages) assert.ok(!NAV_ITEMS.some((i) => i.href === p.href && p.href !== area), `${p.href} is not a sidebar entry of its own`);
      assert.equal(new Set(pages.map((p) => p.id)).size, pages.length, `${area}: tab ids are unique`);
    }
  });

  it('every tab is a real route with its own page, and every area has an error boundary of its own', () => {
    for (const [area, pages] of Object.entries(SUB_PAGES)) {
      assert.ok(existsSync(app(`${area}/error.tsx`)), `${area}/error.tsx keeps the header and tabs when a tab fails`);
      for (const p of pages) {
        const route = area === '/operations' && p.href !== area ? '/operations/[kind]' : p.href;
        assert.ok(existsSync(app(`${route}/page.tsx`)), `${p.href} has a page`);
      }
    }
  });

  it('every tab label exists in English and Arabic, and Arabic says «مرئي», never «فيديو»', () => {
    const te = createTranslator('en');
    const ta = createTranslator('ar');
    for (const pages of Object.values(SUB_PAGES)) {
      for (const p of pages) {
        assert.notEqual(te(p.label), p.label, `${p.label} (en)`);
        assert.notEqual(ta(p.label), p.label, `${p.label} (ar)`);
        assert.doesNotMatch(ta(p.label), /فيديو/);
      }
    }
    for (const area of ['delivery', 'operations', 'costs', 'newsletter'] as const) assert.ok(en.subPages[area].label && ar.subPages[area].label);
    assert.doesNotMatch(JSON.stringify(ar.subPages), /فيديو/);
  });

  it('moderators see Delivery as the Live tab only; admins see every tab', () => {
    assert.deepEqual(visibleSubPages('/delivery', moderator).map((p) => p.id), ['live']);
    assert.deepEqual(visibleSubPages('/delivery', admin).map((p) => p.id), ['overview', 'live', 'jobs', 'troubleshooting', 'hdr']);
    assert.deepEqual(visibleSubPages('/nowhere', admin), []);
  });

  it('finds the tab of a path: the most specific one, the area page only on its own path', () => {
    assert.equal(currentSubPage('/delivery', '/delivery')?.id, 'overview');
    assert.equal(currentSubPage('/delivery', '/delivery/jobs')?.id, 'jobs');
    assert.equal(currentSubPage('/delivery', '/delivery/troubleshooting')?.id, 'troubleshooting');
    assert.equal(currentSubPage('/operations', '/operations/d1')?.id, 'd1');
    assert.equal(currentSubPage('/costs', '/costs/settings')?.id, 'settings');
    assert.equal(currentSubPage('/newsletter', '/newsletter/subscribers')?.id, 'subscribers');
    assert.equal(currentSubPage('/delivery', '/delivery/unknown'), undefined);
    assert.equal(currentSubPage('/delivery', '/deliveryx'), undefined);
  });
});

describe('breadcrumb and ⌘K', () => {
  const items = visibleItems(admin);

  it('the breadcrumb names the tab, and the area links back to its own page from the other tabs', () => {
    assert.deepEqual(breadcrumbs('/delivery/jobs', items), [{ label: 'nav.groupOperations' }, { label: 'nav.delivery', href: '/delivery' }, { label: 'subPages.delivery.jobs' }]);
    assert.deepEqual(breadcrumbs('/delivery', items), [{ label: 'nav.groupOperations' }, { label: 'nav.delivery' }, { label: 'subPages.delivery.overview' }]);
    assert.deepEqual(breadcrumbs('/newsletter/subscribers', items), [{ label: 'nav.groupSite' }, { label: 'nav.newsletter', href: '/newsletter' }, { label: 'newsletter.tabs.subscribers' }]);
    // Areas that are not split keep two crumbs
    assert.deepEqual(breadcrumbs('/videos', items), [{ label: 'nav.groupContent' }, { label: 'nav.videos' }]);
  });

  it('⌘K lists the tabs after the sidebar pages, as "Area › Tab", by the same access rules', () => {
    const entries = pageEntries(items, admin);
    assert.deepEqual(entries.slice(0, items.length), items, 'the sidebar pages come first (the palette opens on them)');
    const jobs = entries.find((e) => e.href === '/delivery/jobs');
    assert.equal(jobs?.parent, 'nav.delivery');
    assert.ok(!entries.some((e) => e.parent && e.href === '/delivery'), 'the area page is listed once, as the sidebar item');
    assert.ok(!pageEntries(visibleItems(moderator), moderator).some((e) => e.href === '/delivery/jobs'), 'a moderator is not offered a tab they may not open');
    const t = createTranslator('en');
    const label = (i: (typeof entries)[number]) => (i.parent ? t('palette.subPage', { area: t(i.parent), page: t(i.label) }) : t(i.label));
    const found = matchPages('delivery trans', entries, label, label);
    assert.deepEqual(found.map((o) => (o.type === 'page' ? o.label : '')), [`${t('nav.delivery')} › Transcodes`]);
    assert.equal(found[0].type === 'page' && found[0].item.href, '/delivery/jobs');
  });
});

describe('old links', () => {
  it('a one-page Delivery link (?video=, ?status=) opens the tab that holds it', () => {
    assert.equal(legacyDeliveryTarget({ video: 'abc12345' }), '/delivery/troubleshooting?video=abc12345');
    assert.equal(legacyDeliveryTarget({ status: 'failed' }), '/delivery/jobs?status=failed');
    assert.equal(legacyDeliveryTarget({ days: '30' }), null);
    assert.equal(legacyDeliveryTarget({}), null);
  });

  it('an old Costs anchor opens the tab that holds that section, which still has that id', () => {
    const tabs = SUB_PAGES['/costs'].map((p) => p.href);
    for (const [hash, target] of Object.entries(COSTS_HASH_TABS)) {
      const [path, anchor] = target.split('#');
      assert.ok(tabs.includes(path), `#${hash} → ${path} is a Costs tab`);
      if (anchor) assert.equal(anchor, hash);
    }
    for (const id of ['connections', 'thresholds']) assert.match(read(`/costs/${id === 'connections' ? 'CostConnections' : 'CostAlertForms'}.tsx`), new RegExp(`id="${id}"`));
  });

  it('Operations ?tab= and Newsletter ?tab=subscribers redirect to their tabs', () => {
    assert.match(read('/operations/page.tsx'), /redirect\(`\/operations\/\$\{tab\}\?/);
    assert.match(read('/newsletter/page.tsx'), /redirect\(`\/newsletter\/subscribers/);
  });

  it('no link points at an anchor of the old one-page Costs', () => {
    for (const file of ['/costs/sections.tsx', '/delivery/sections.tsx']) assert.doesNotMatch(read(file), /href="(\/costs)?#(connections|thresholds|databases)"/);
  });
});

describe('each tab loads only its own data', () => {
  // The admin-api reads each Delivery tab may make: one failing never reaches the others
  const DELIVERY: Record<string, { uses: string[]; never: string[] }> = {
    '/delivery/page.tsx': { uses: ['getMediaSummary', 'getMonthlyBudget'], never: ['listMediaJobs', 'getTranscodeTroubleshoot', 'getHdrCheck', 'getMediaQoeLive'] },
    '/delivery/live/page.tsx': { uses: ['getMediaLive', 'getMediaQoeLive'], never: ['getMediaSummary', 'listMediaJobs', 'getTranscodeTroubleshoot', 'getHdrCheck'] },
    '/delivery/jobs/page.tsx': { uses: ['listMediaJobs'], never: ['getMediaSummary', 'getTranscodeTroubleshoot', 'getHdrCheck', 'getMediaQoeLive'] },
    '/delivery/troubleshooting/page.tsx': { uses: ['getTranscodeTroubleshoot'], never: ['getMediaSummary', 'listMediaJobs', 'getHdrCheck', 'getMediaQoeLive'] },
    '/delivery/hdr/page.tsx': { uses: ['getHdrCheck'], never: ['getMediaSummary', 'listMediaJobs', 'getTranscodeTroubleshoot', 'getMediaQoeLive'] },
    '/operations/page.tsx': { uses: ['getOpsOverview'], never: ['getOpsSeries', 'listOpsResources'] },
    '/operations/[kind]/page.tsx': { uses: ['getOpsSeries', 'listOpsResources'], never: ['getOpsOverview'] },
    '/newsletter/page.tsx': { uses: ['listNewsletterIssues'], never: ['listNewsletterSubscribers'] },
    '/newsletter/subscribers/page.tsx': { uses: ['listNewsletterSubscribers'], never: ['listNewsletterIssues', 'getNewsletterIssue'] },
    '/costs/databases/page.tsx': { uses: ['getCostDatabases'], never: [] },
    '/costs/page.tsx': { uses: [], never: ['getCostDatabases'] },
  };
  for (const [file, { uses, never }] of Object.entries(DELIVERY)) {
    it(file, () => {
      const src = read(file);
      for (const name of uses) assert.match(src, new RegExp(`\\b${name}\\(`), `${file} reads ${name}`);
      for (const name of never) assert.doesNotMatch(src, new RegExp(`\\b${name}\\b`), `${file} never reads ${name}`);
    });
  }

  it('a tab whose read fails says so in place (SectionLoadError or its own alert), it never throws', () => {
    assert.match(read('/delivery/page.tsx'), /testId="delivery-summary-error"/);
    assert.match(read('/delivery/jobs/page.tsx'), /testId="delivery-jobs-error"/);
    assert.match(read('/delivery/hdr/page.tsx'), /failed=\{hdr === undefined\}/);
    assert.match(read('/costs/databases/page.tsx'), /testId="costs-databases-error"/);
    for (const file of ['/delivery/jobs/page.tsx', '/delivery/troubleshooting/page.tsx', '/delivery/hdr/page.tsx']) assert.match(read(file), /catch \(error\)/, file);
  });
});

describe('the tab bar', () => {
  it('is a nav of links, the current one aria-current="page", in the shared tab look', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'ar', children: null } as never,
        React.createElement(PriorityTabs, {
          label: 'أقسام التوصيل',
          testId: 'delivery-tabs',
          tabTestIdPrefix: 'delivery-tab-',
          ...PAGE_TAB_CLASSES,
          tabs: visibleSubPages('/delivery', admin).map((p) => ({ id: p.id, label: createTranslator('ar')(p.label as MessageKey), href: p.href, current: p.id === 'jobs' })),
        }),
      ),
    );
    assert.match(html, /^<nav aria-label="أقسام التوصيل"/);
    assert.match(html, /<a[^>]*href="\/delivery\/jobs"[^>]*aria-current="page"[^>]*data-testid="delivery-tab-jobs"|<a[^>]*aria-current="page"[^>]*href="\/delivery\/jobs"/);
    assert.equal((html.match(/aria-current="page"/g) ?? []).length, 1);
    // A tab is at least 44px tall on touch screens, and never wraps
    assert.match(PAGE_TAB_CLASSES.tabClassName, /\bmin-h-11\b/);
    assert.match(PAGE_TAB_CLASSES.tabClassName, /\bwhitespace-nowrap\b/);
  });

  it('every split area uses the one shared tab bar, never its own row of links', () => {
    for (const file of ['/delivery/layout.tsx', '/operations/layout.tsx', '/costs/frame.tsx', '/newsletter/layout.tsx']) {
      assert.match(read(file), /<PageTabs area="\/[a-z]+"/, file);
    }
    assert.doesNotMatch(read('/newsletter/page.tsx'), /newsletter-tab-/);
  });
});

describe('data tables on a phone (2026-11-30: no box of cut-off columns)', () => {
  const css = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');

  it('a stack-table becomes one block per row below md, each cell led by its column name', () => {
    assert.match(css, /@media \(max-width: 767px\) \{\s*\.stack-table \{/);
    assert.match(css, /\[data-label\]::before \{\s*content: attr\(data-label\);/);
    // Hidden and empty cells stay hidden (an unlayered display:block would beat Tailwind's hidden)
    assert.match(css, /:is\(:empty, \.hidden, \[class~='max-md:hidden'\], \[class~='max-sm:hidden'\]\) \{\s*display: none;/);
  });

  it('Transcodes and the monthly projection stack, every body cell named; the video id is one token', () => {
    const jobs = read('/delivery/JobsTable.tsx');
    assert.match(jobs, /stackTable\.className/);
    for (const col of ['colStatus', 'colVideo', 'colTime', 'colRungs', 'colContainer', 'colError']) assert.match(jobs, new RegExp(`stackTable\\.cell\\(t\\('mediaDelivery\\.${col}'\\)\\)`), col);
    assert.doesNotMatch(jobs, /break-all`\}>\{job\.video_id\}/, 'the id is never broken every few characters');
    assert.match(jobs, /truncate align-bottom font-mono text-xs`\} title=\{job\.video_id\}/);
    const projection = read('/delivery/sections.tsx');
    assert.match(projection, /data-testid="delivery-projection"/);
    assert.match(projection, /stackTable\.cell\(scaleName\[p\.scale\.id\]\)/);
  });
});
