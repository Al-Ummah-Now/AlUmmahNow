/**
 * Areas split into sub-pages (owner, 2026-11-30: "pages like delivery should be split to tabs if not more pages";
 * regrouped 2026-12-01 into Media pipeline and Analytics, test/admin-ia.test.ts):
 * one tab registry (nav-model SUB_PAGES) drives the tab bar, the breadcrumb and ⌘K; every tab is a real route
 * that loads only its own data, inside an error boundary that keeps the other tabs working; old one-page links
 * still land on the tab that now holds what they pointed at.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { breadcrumbs, currentSubPage, NAV_ITEMS, pageEntries, SUB_PAGES, visibleItems, visibleSubPages, type NavAccess } from '../src/components/shell/nav-model';
import { matchPages } from '../src/components/shell/palette-model';
import { ALERTS_HASH_TABS, COSTS_HASH_TABS, costsHashTarget } from '../src/app/(protected)/costs/HashRedirect';
import { PAGE_TAB_CLASSES } from '../src/components/PageTabs';
import { navAccessFor } from '../src/lib/nav-access-for';
import { PriorityTabs } from '../src/components/PriorityTabs';
import { I18nProvider } from '../src/i18n/I18nProvider';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator, type MessageKey } from '../src/i18n/translate';

(globalThis as { React?: unknown }).React = React;

const moderator: NavAccess = { contact: false, processing: false, errors: false, manageUsers: false, staleUploads: false, media: false, mediaRead: true, ops: false };
const admin: NavAccess = { contact: true, processing: true, errors: true, manageUsers: true, staleUploads: true, media: true, mediaRead: true, ops: true, audit: true, settings: true };
const app = (path: string) => new URL(`../src/app/(protected)${path}`, import.meta.url);
const read = (path: string) => readFileSync(app(path), 'utf8');

describe('the tab registry', () => {
  it('splits every area with more than one page, or more than one Save, into tabs; each area keeps one sidebar entry', () => {
    assert.deepEqual(Object.keys(SUB_PAGES).sort(), ['/ads', '/analytics', '/captions-settings', '/comments', '/costs', '/discovery', '/live-streaming', '/media', '/moderation/review', '/newsletter', '/operations', '/platform-settings', '/social', '/status', '/users']);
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
        const route = area === '/operations' && p.href !== area && !existsSync(app(`${p.href}/page.tsx`)) ? '/operations/[kind]' : p.href;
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
    for (const area of ['media', 'analytics', 'operations', 'costs', 'newsletter', 'users', 'review', 'platform', 'discovery', 'live', 'social', 'status'] as const) assert.ok(en.subPages[area].label && ar.subPages[area].label);
    assert.doesNotMatch(JSON.stringify(ar.subPages), /فيديو/);
  });

  it('moderators see Media pipeline as its Overview only; admins see every tab; hiding Invites leaves no strip', () => {
    assert.deepEqual(visibleSubPages('/media', moderator).map((p) => p.id), ['overview']);
    assert.deepEqual(visibleSubPages('/media', admin).map((p) => p.id), ['overview', 'processing', 'troubleshooting', 'delivery', 'providers', 'playback-failures', 'thumbnails', 'hdr', 'formats', 'uploads', 'stale-uploads', 'backfill']);
    assert.deepEqual(visibleSubPages('/users', admin).map((p) => p.id), ['users', 'invites']);
    assert.deepEqual(visibleSubPages('/users', moderator).map((p) => p.id), ['users', 'invites']);
    assert.deepEqual(visibleSubPages('/users', { ...admin, invites: false }).map((p) => p.id), ['users']);
    assert.deepEqual(visibleSubPages('/nowhere', admin), []);
  });

  it('Costs: Alerts for every admin who reads costs; Connections and Rates (ops:manage) for super admins only', () => {
    assert.deepEqual(visibleSubPages('/costs', admin).map((p) => p.id), ['overview', 'cloudflare', 'trend', 'fixed', 'alerts']);
    assert.deepEqual(visibleSubPages('/costs', { ...admin, superAdmin: true }).map((p) => p.id), ['overview', 'cloudflare', 'trend', 'fixed', 'alerts', 'connections', 'rates']);
    assert.deepEqual(visibleSubPages('/costs', navAccessFor('admin')).map((p) => p.id), ['overview', 'cloudflare', 'trend', 'fixed', 'alerts']);
    assert.deepEqual(visibleSubPages('/costs', navAccessFor('super_admin')).map((p) => p.id), ['overview', 'cloudflare', 'trend', 'fixed', 'alerts', 'connections', 'rates']);
    // The page checks the same tab, so an admin's link to Connections lands on their first Costs tab, not a hollow page
    assert.match(read('/costs/connections/page.tsx'), /requireTab\('\/costs', 'connections'\)/);
    assert.match(read('/costs/connections/page.tsx'), /d\?\.canManage &&/);
    // One Save per page (owner 2026-12-20): the rates have their own tab
    assert.doesNotMatch(read('/costs/connections/page.tsx'), /<CostRatesForm/);
    assert.match(read('/costs/rates/page.tsx'), /requireTab\('\/costs', 'rates'\)/);
    assert.ok(!existsSync(new URL('../src/app/(protected)/costs/settings', import.meta.url)), 'no /costs/settings page: middleware moves it');
  });

  it('finds the tab of a path: the most specific one, the area page only on its own path', () => {
    assert.equal(currentSubPage('/media', '/media')?.id, 'overview');
    assert.equal(currentSubPage('/media', '/media/processing')?.id, 'processing');
    assert.equal(currentSubPage('/media', '/media/troubleshooting')?.id, 'troubleshooting');
    assert.equal(currentSubPage('/analytics', '/analytics/web-vitals')?.id, 'web-vitals');
    assert.equal(currentSubPage('/operations', '/operations/jobs')?.id, 'jobs');
    assert.equal(currentSubPage('/operations', '/operations/d1')?.id, 'd1');
    assert.equal(currentSubPage('/costs', '/costs/alerts')?.id, 'alerts');
    assert.equal(currentSubPage('/costs', '/costs/connections')?.id, 'connections');
    assert.equal(currentSubPage('/costs', '/costs/settings'), undefined, 'the old tab is gone (middleware moves it)');
    assert.equal(currentSubPage('/newsletter', '/newsletter/subscribers')?.id, 'subscribers');
    assert.equal(currentSubPage('/users', '/users')?.id, 'users');
    assert.equal(currentSubPage('/users', '/users/invites')?.id, 'invites');
    assert.equal(currentSubPage('/users', '/users/invites/new')?.id, 'invites');
    assert.equal(currentSubPage('/users', '/users/usr_123'), undefined);
    assert.equal(currentSubPage('/media', '/media/unknown'), undefined);
    assert.equal(currentSubPage('/media', '/mediax'), undefined);
  });
});

describe('breadcrumb and ⌘K', () => {
  const items = visibleItems(admin);

  it('the breadcrumb names the tab, and the area links back to its own page from the other tabs', () => {
    assert.deepEqual(breadcrumbs('/media/processing', items), [{ label: 'nav.groupMedia' }, { label: 'nav.media', href: '/media' }, { label: 'subPages.media.processing' }]);
    assert.deepEqual(breadcrumbs('/media', items), [{ label: 'nav.groupMedia' }, { label: 'nav.media' }, { label: 'subPages.media.overview' }]);
    // The Overview group (Dashboard, Analytics) has no crumb of its own, as before
    assert.deepEqual(breadcrumbs('/analytics/playback', items), [{ label: 'nav.analytics', href: '/analytics' }, { label: 'subPages.analytics.playback' }]);
    assert.deepEqual(breadcrumbs('/operations/indices', items), [{ label: 'nav.operations', href: '/operations' }, { label: 'subPages.operations.indices' }]);
    assert.deepEqual(breadcrumbs('/newsletter/subscribers', items), [{ label: 'nav.groupSite' }, { label: 'nav.newsletter', href: '/newsletter' }, { label: 'newsletter.tabs.subscribers' }]);
    assert.deepEqual(breadcrumbs('/users', items), [{ label: 'nav.groupPeople' }, { label: 'nav.users' }]);
    assert.deepEqual(breadcrumbs('/users/invites', items), [{ label: 'nav.groupPeople' }, { label: 'nav.users', href: '/users' }, { label: 'subPages.users.invites' }]);
    assert.deepEqual(breadcrumbs('/users/invites/new', items), [{ label: 'nav.groupPeople' }, { label: 'nav.users', href: '/users' }, { label: 'subPages.users.invites' }]);
    assert.deepEqual(breadcrumbs('/users/usr_123', items), [{ label: 'nav.groupPeople' }, { label: 'nav.users', href: '/users' }]);
    // Areas that are not split keep two crumbs
    assert.deepEqual(breadcrumbs('/videos', items), [{ label: 'nav.groupContent' }, { label: 'nav.videos' }]);
  });

  it('⌘K lists the tabs after the sidebar pages, as "Area › Tab", by the same access rules', () => {
    const entries = pageEntries(items, admin);
    assert.deepEqual(entries.slice(0, items.length), items, 'the sidebar pages come first (the palette opens on them)');
    const processing = entries.find((e) => e.href === '/media/processing');
    assert.equal(processing?.parent, 'nav.media');
    assert.ok(!entries.some((e) => e.parent && e.href === '/media'), 'the area page is listed once, as the sidebar item');
    assert.ok(!pageEntries(visibleItems(moderator), moderator).some((e) => e.href === '/media/processing'), 'a moderator is not offered a tab they may not open');
    // A tab entry goes to the tab itself, never to the area's first open tab
    assert.ok(entries.filter((e) => e.parent).every((e) => e.to === undefined));
    const t = createTranslator('en');
    const label = (i: (typeof entries)[number]) => (i.parent ? t('palette.subPage', { area: t(i.parent), page: t(i.label) }) : t(i.label));
    const found = matchPages('media pipeline processing', entries, label, label);
    assert.deepEqual(found.map((o) => (o.type === 'page' ? o.label : '')), [`${t('nav.media')} › Processing`]);
    assert.equal(found[0].type === 'page' && found[0].item.href, '/media/processing');
    const vitals = matchPages('web vitals', entries, label, label);
    assert.equal(vitals[0]?.type === 'page' && vitals[0].item.href, '/analytics/web-vitals');
  });
});

describe('old links', () => {
  it('an old Costs anchor opens the tab that holds that section, which still has that id', () => {
    const tabs = [...SUB_PAGES['/costs'], ...SUB_PAGES['/operations']].map((p) => p.href);
    // Database capacity moved to Operations › D1 (2026-12-01)
    assert.equal(COSTS_HASH_TABS.databases, '/operations/d1');
    for (const [hash, target] of Object.entries(COSTS_HASH_TABS)) {
      const [path, anchor] = target.split('#');
      assert.ok(tabs.includes(path), `#${hash} → ${path} is a Costs or Operations tab`);
      if (anchor) assert.equal(anchor, hash);
    }
    for (const [id, file] of [['connections', 'CostConnections'], ['thresholds', 'CostAlertForms'], ['rates', 'CostRatesForm']]) assert.match(read(`/costs/${file}.tsx`), new RegExp(`id="${id}"`));
  });

  it('the old "Alerts and connections" tab: on Alerts, a hash of a section now on Connections or Rates opens that tab', () => {
    // middleware.ts sends /costs/settings to /costs/alerts and the browser keeps the hash
    assert.equal(costsHashTarget(ALERTS_HASH_TABS, '#connections'), '/costs/connections#connections');
    assert.equal(costsHashTarget(ALERTS_HASH_TABS, '#rates'), '/costs/rates#rates');
    assert.equal(costsHashTarget(ALERTS_HASH_TABS, '#connection-cloudflare_old'), '/costs/connections#connection-cloudflare_old');
    // #thresholds and #my-alerts are on Alerts itself: no hop
    assert.equal(costsHashTarget(ALERTS_HASH_TABS, '#thresholds'), null);
    assert.equal(costsHashTarget(ALERTS_HASH_TABS, '#my-alerts'), null);
    assert.equal(costsHashTarget(ALERTS_HASH_TABS, ''), null);
    // From the one long page (/costs#…)
    assert.equal(costsHashTarget(COSTS_HASH_TABS, '#connections'), '/costs/connections#connections');
    assert.equal(costsHashTarget(COSTS_HASH_TABS, '#thresholds'), '/costs/alerts#thresholds');
    assert.equal(costsHashTarget(COSTS_HASH_TABS, '#my-alerts'), '/costs/alerts');
    assert.equal(costsHashTarget(COSTS_HASH_TABS, '#connection-bunny'), '/costs/connections#connection-bunny');
    assert.equal(costsHashTarget(COSTS_HASH_TABS, '#nope'), null);
    // Only the tables' own keys: an Object.prototype name is no tab (it would be a function, and split() would throw)
    for (const name of ['#toString', '#constructor', '#valueOf', '#hasOwnProperty', '#__proto__']) {
      assert.equal(costsHashTarget(COSTS_HASH_TABS, name), null, name);
      assert.equal(costsHashTarget(ALERTS_HASH_TABS, name), null, name);
      assert.equal(costsHashTarget(COSTS_HASH_TABS, name, navAccessFor('admin')), null, name);
    }
    // An admin who may not open Connections stays put (no loop through Connections' redirect to Overview)
    const plain = navAccessFor('admin');
    assert.equal(costsHashTarget(COSTS_HASH_TABS, '#connections', plain), null);
    assert.equal(costsHashTarget(ALERTS_HASH_TABS, '#connections', plain), null);
    assert.equal(costsHashTarget(COSTS_HASH_TABS, '#connection-cloudflare', plain), null);
    assert.equal(costsHashTarget(COSTS_HASH_TABS, '#thresholds', plain), '/costs/alerts#thresholds');
    assert.equal(costsHashTarget(COSTS_HASH_TABS, '#databases', plain), '/operations/d1');
    assert.equal(costsHashTarget(COSTS_HASH_TABS, '#connections', navAccessFor('super_admin')), '/costs/connections#connections');
    assert.match(read('/costs/alerts/page.tsx'), /<CostsHashRedirect tab="alerts" \/>/);
    assert.match(read('/costs/CostConnections.tsx'), /id=\{`connection-\$\{/);
  });

  it('Operations ?tab= and Newsletter ?tab=subscribers redirect to their tabs', () => {
    assert.match(read('/operations/page.tsx'), /redirect\(`\/operations\/\$\{tab\}\?/);
    assert.match(read('/newsletter/page.tsx'), /redirect\(`\/newsletter\/subscribers/);
  });

  it('no link points at an anchor of the old one-page Costs', () => {
    for (const file of ['/costs/sections.tsx', '/media/sections.tsx']) assert.doesNotMatch(read(file), /href="(\/costs)?#(connections|thresholds|databases)"/);
  });
});

describe('each tab loads only its own data', () => {
  // The admin-api reads each tab may make: one failing never reaches the others
  const MEDIA = ['getMediaSummary', 'getMonthlyBudget', 'listMediaJobs', 'listProcessingVideos', 'getTranscodeTroubleshoot', 'getHdrCheck', 'getMediaQoeLive', 'getMediaLive', 'getMediaProviders', 'getTranscodeLimit', 'listThumbnailRuns', 'getStaleUploads', 'listBackfillRuns', 'getLatestVideoFormatRun', 'getVitalsSummary', 'getCostDatabases'];
  const only = (uses: string[], also: string[] = []) => ({ uses, never: MEDIA.filter((n) => !uses.includes(n) && !also.includes(n)) });
  const TABS: Record<string, { uses: string[]; never: string[] }> = {
    '/media/page.tsx': only(['getMediaLive', 'listProcessingVideos']),
    // Its summary (2026-12-01 overhaul): transcoding now, queued and the oldest wait (getMediaLive), failed in 24 h (getProcessingCounts)
    '/media/processing/page.tsx': only(['listProcessingVideos', 'listMediaJobs', 'getMediaLive', 'getProcessingCounts']),
    '/media/troubleshooting/page.tsx': only(['getTranscodeTroubleshoot']),
    '/media/delivery/page.tsx': only(['getMediaSummary', 'getMonthlyBudget']),
    '/media/providers/page.tsx': only(['getMediaProviders', 'getTranscodeLimit']),
    '/media/thumbnails/page.tsx': only(['listThumbnailRuns']),
    '/media/hdr/page.tsx': only(['getHdrCheck']),
    '/media/formats/page.tsx': only(['getLatestVideoFormatRun']),
    '/media/stale-uploads/page.tsx': only(['getStaleUploads']),
    '/media/backfill/page.tsx': only(['listBackfillRuns'], ['getMediaProviders']),
    '/analytics/web-vitals/page.tsx': only(['getVitalsSummary']),
    '/analytics/playback/page.tsx': only(['getMediaQoeLive', 'getMediaSummary']),
    '/operations/page.tsx': { uses: ['getOpsOverview', 'getCostDatabases'], never: ['getOpsSeries', 'listOpsResources'] },
    '/operations/[kind]/page.tsx': { uses: ['getOpsSeries', 'listOpsResources', 'getCostDatabases'], never: ['getOpsOverview'] },
    '/operations/abuse/page.tsx': { uses: ['getAbuseSummary'], never: ['getOpsOverview', 'getOpsSeries', 'listJobs', 'getIndexStatus'] },
    '/operations/jobs/page.tsx': { uses: ['listJobsPage'], never: ['getOpsOverview', 'getOpsSeries', 'getAbuseSummary', 'getIndexStatus'] },
    '/operations/indices/page.tsx': { uses: ['getIndexStatus'], never: ['getOpsOverview', 'getOpsSeries', 'getAbuseSummary', 'listJobs'] },
    '/newsletter/page.tsx': { uses: ['listNewsletterIssues'], never: ['listNewsletterSubscribers'] },
    '/newsletter/subscribers/page.tsx': { uses: ['listNewsletterSubscribers'], never: ['listNewsletterIssues', 'getNewsletterIssue'] },
    '/users/page.tsx': { uses: ['listUsers'], never: ['listInvites'] },
    '/users/invites/page.tsx': { uses: ['listInvites'], never: ['listUsers'] },
    '/costs/page.tsx': { uses: [], never: ['getCostDatabases'] },
  };
  for (const [file, { uses, never }] of Object.entries(TABS)) {
    it(file, () => {
      const src = read(file);
      for (const name of uses) assert.match(src, new RegExp(`\\b${name}\\(`), `${file} reads ${name}`);
      for (const name of never) assert.doesNotMatch(src, new RegExp(`\\b${name}\\b`), `${file} never reads ${name}`);
    });
  }

  it('a tab whose read fails says so in place (SectionLoadError or its own alert), it never throws', () => {
    assert.match(read('/media/delivery/page.tsx'), /testId="delivery-summary-error"/);
    assert.match(read('/media/processing/page.tsx'), /'delivery-jobs-error'/);
    assert.match(read('/media/processing/page.tsx'), /'processing-error'/);
    assert.match(read('/media/hdr/page.tsx'), /failed=\{hdr === undefined\}/);
    assert.match(read('/media/page.tsx'), /testId="media-attention-error"/);
    assert.match(read('/analytics/playback/page.tsx'), /testId="playback-summary-error"/);
    assert.match(read('/operations/[kind]/page.tsx'), /testId="ops-databases-error"/);
    for (const file of ['/media/processing/page.tsx', '/media/troubleshooting/page.tsx', '/media/hdr/page.tsx', '/media/thumbnails/page.tsx', '/operations/indices/page.tsx', '/operations/jobs/page.tsx']) assert.match(read(file), /catch \((error|e)\)/, file);
    for (const file of ['/media/page.tsx', '/media/backfill/page.tsx', '/analytics/playback/page.tsx']) assert.match(read(file), /Promise\.allSettled/, file);
  });
});

describe('the tab bar', () => {
  it('is a nav of links, the current one aria-current="page", in the shared tab look', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'ar', children: null } as never,
        // Its links ask for the app's router, as on every admin page
        React.createElement(AppRouterContext.Provider, { value: { push: () => {} } as never }, React.createElement(PriorityTabs, {
          label: 'أقسام مسار المرئيات',
          testId: 'media-tabs',
          tabTestIdPrefix: 'media-tab-',
          ...PAGE_TAB_CLASSES,
          tabs: visibleSubPages('/media', admin).map((p) => ({ id: p.id, label: createTranslator('ar')(p.label as MessageKey), href: p.href, current: p.id === 'processing' })),
        })),
      ),
    );
    assert.match(html, /^<nav aria-label="أقسام مسار المرئيات"/);
    assert.match(html, /<a[^>]*href="\/media\/processing"[^>]*aria-current="page"[^>]*data-testid="media-tab-processing"|<a[^>]*aria-current="page"[^>]*href="\/media\/processing"/);
    assert.equal((html.match(/aria-current="page"/g) ?? []).length, 1);
    // A tab is at least 44px tall on touch screens, and never wraps
    assert.match(PAGE_TAB_CLASSES.tabClassName, /\bmin-h-11\b/);
    assert.match(PAGE_TAB_CLASSES.tabClassName, /\bwhitespace-nowrap\b/);
  });

  it('every split area uses the one shared tab bar, never its own row of links', () => {
    for (const file of ['/media/layout.tsx', '/analytics/layout.tsx', '/operations/layout.tsx']) assert.match(read(file), /<AreaLayout area="\/[a-z]+"/, file);
    for (const file of ['/costs/frame.tsx', '/newsletter/layout.tsx', '/users/frame.tsx']) assert.match(read(file), /<PageTabs area="\/[a-z]+"/, file);
    assert.match(readFileSync(new URL('../src/components/AreaLayout.tsx', import.meta.url), 'utf8'), /<PageTabs area=\{area\}/);
    assert.doesNotMatch(read('/newsletter/page.tsx'), /newsletter-tab-/);
    assert.doesNotMatch(read('/users/page.tsx'), /users-invites-link/);
    assert.doesNotMatch(read('/users/invites/page.tsx'), /BackLink/);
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

  it('the review queue names your own claim and another reviewer\'s, so neither row reads as free', () => {
    const queue = read('/moderation/review/page.tsx');
    assert.match(queue, /row\.assigned_to_me && row\.claim_expires_at && <p [^>]*data-testid="review-row-mine">\{t\('review\.heldByMeShort'\)\}/);
    assert.match(queue, /data-testid="review-row-held"/);
  });

  it('the review queue stacks, so a title and its reviewer never squeeze the other columns; every other cell is named', () => {
    const queue = read('/moderation/review/page.tsx');
    assert.match(queue, /stackTable\.className/);
    for (const col of ['why', 'status', 'since']) assert.match(queue, new RegExp(`stackTable\\.cell\\(t\\('review\\.columns\\.${col}'\\)\\)`), col);
  });

  it('Transcodes and the monthly projection stack, every body cell named; the video id is one token', () => {
    const jobs = read('/media/JobsTable.tsx');
    assert.match(jobs, /stackTable\.className/);
    for (const col of ['colStatus', 'colVideo', 'colTime', 'colRungs', 'colContainer', 'colError']) assert.match(jobs, new RegExp(`stackTable\\.cell\\(t\\('mediaDelivery\\.${col}'\\)\\)`), col);
    assert.doesNotMatch(jobs, /break-all`\}>\{job\.video_id\}/, 'the id is never broken every few characters');
    assert.match(jobs, /<CellValue value=\{job\.video_id\} kind="id"/);
    const projection = read('/media/sections.tsx');
    assert.match(projection, /data-testid="delivery-projection"/);
    assert.match(projection, /stackTable\.cell\(scaleName\[p\.scale\.id\]\)/);
  });
});
