/**
 * The admin guide read from the wiki (wiki AUN-ADMIN-HELP "The full admin guide"): the synced bundle is
 * indexed by id, alias, tip and slug; an admin page finds its article by route; every link is checked
 * again before it becomes an href (public wiki input); pictures sit under their heading; the help panel's
 * URL state; the shared renderer (new-tab links say so, Arabic digits, the "card on the page" label).
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
(globalThis as unknown as { React: unknown }).React = React;
import type { AdminHelpBundle, AdminHelpPage } from '@al-ummah/shared-types';
import { areaForRoute, findHelp, indexGuide, listingPages, pageForRoute, pageView, routeHelpSlug, type HelpBlock } from '../src/lib/help/guide-model';
import { readPanelResult } from '../src/lib/help/panel-cache';
import { readGuide, type HelpCopy } from '../src/lib/help/guide-cache';
import { closeHelp, helpDepth, helpParamValue, openHelp, parseHelpParam, replaceHelp, toggleHelp, withHelpParam } from '../src/lib/help/panel-url';
import { HelpContent, HelpReferences } from '../src/components/help/HelpContent';
import { helpContentLabels } from '../src/components/help/labels';
import { createTranslator } from '../src/i18n/translate';

function page(id: string, path: string, over: Partial<AdminHelpPage> = {}): AdminHelpPage {
  return {
    id, kind: 'page', area: 'operations', title: id, short: null, summary: `About ${id}`, route: null, roles: ['admin'], feature: null, job: null, parent: null, order: null,
    aliases: [], badges: [], see_also: [], backlinks: [], path: `help/videos-admin/en/${path}.md`, updated: { sha: null, date: '2026-12-09T22:20:01-05:00', pr: 395 },
    headings: [], tips: {}, references: [], screenshots: [], body: [], ...over,
  };
}

const overview = page('costs.overview', 'costs/overview', {
  title: 'Costs: Overview', short: 'Overview', route: '/costs', aliases: ['costs.home', 'costs.alerts'], badges: ['badge.costs.estimate'],
  headings: [{ id: 'budget', level: 2, text: 'Budget' }],
  tips: { 'costs.overview.budget': { anchor: 'budget', kind: 'card', text: 'Month to date.', caution: null } },
  see_also: ['costs.alerts', 'costs.overview', 'term.estimate', 'missing.page', 'term.estimate'],
  backlinks: ['term.estimate'],
  references: [
    { id: 'b', n: 2, provider: 'bunny', url: 'https://docs.bunny.net/docs/stream-pricing', title: 'Stream pricing', why: null },
    { id: 'a', n: 1, provider: 'cloudflare', url: 'https://developers.cloudflare.com/workers/platform/pricing/', title: 'Workers pricing', why: 'Included usage.' },
    { id: 'x', n: 3, provider: 'cloudflare', url: 'http://insecure.example.com/', title: 'Insecure', why: null },
  ],
  screenshots: [
    { id: 'top', route: '/costs', anchor: null, focus: null, caption: 'Costs', files: { 'desktop.dark': { file: 'a.webp', hash: '0123456789abcdef' } } },
    { id: 'card', route: '/costs', anchor: 'budget', focus: null, caption: null, files: { 'phone.light': { file: 'b.webp', hash: 'fedcba9876543210' } } },
    { id: 'none-yet', route: '/costs', anchor: null, focus: null, caption: null, files: {} },
    { id: 'bad', route: '/costs', anchor: null, focus: null, caption: null, files: { 'desktop.light': { file: 'c.webp', hash: '../../etc' } } },
  ],
  body: [
    { t: 'p', c: ['Intro with ', { t: 'link', to: 'term', id: 'term.estimate', anchor: null, c: ['an estimate'] }, { t: 'ref', id: 'a', n: 1 }, { t: 'ref', id: 'z', n: null }] },
    { t: 'h', level: 2, id: 'budget', c: ['Budget'] },
    {
      t: 'p',
      c: [
        { t: 'link', to: 'page', id: 'costs.alerts', anchor: 'levels', c: ['alerts'] },
        ' ',
        { t: 'link', to: 'page', id: 'nope.missing', anchor: null, c: ['gone'] },
        ' ',
        { t: 'link', to: 'admin', path: '/costs/alerts', c: ['Alerts tab'] },
        ' ',
        { t: 'link', to: 'admin', path: '//evil.example.com', c: ['evil admin'] },
        ' ',
        { t: 'link', to: 'external', url: 'javascript:alert(1)', c: ['evil external'] },
        ' ',
        { t: 'link', to: 'external', url: 'https://www.cloudflare.com/', c: ['Cloudflare'] },
        ' ',
        { t: 'link', to: 'page', id: 'costs.overview.budget', anchor: null, c: ['the Budget card'] },
      ],
    },
    { t: 'table', align: [null, 'end'], head: [['Key'], ['What']], rows: [[[{ t: 'code', v: 'F1' }], ['Help']]] },
  ],
});
const alerts = page('costs.alerts.page', 'costs/alerts', { title: 'Costs: Alerts', route: '/costs/alerts', aliases: ['costs.alerts'] });
const task = page('task.costs.set-budget', 'tasks/set-monthly-budget', { kind: 'task', title: 'Set a monthly budget', route: '/costs/alerts' });
const taskOnly = page('task.jobs.retry', 'tasks/retry', { kind: 'task', title: 'Retry a failed job', route: '/operations/jobs#failed' });
const term = page('term.estimate', 'glossary/estimate', { kind: 'glossary', title: 'Estimate', area: 'operations', roles: ['moderator', 'admin', 'super_admin'] });
const sameSlugAsArea = page('site.home', 'site', { area: 'site', title: 'Site page' });

const bundle: AdminHelpBundle = {
  schema: 1, app: 'videos-admin', locale: 'en', commit: 'e402b972dee6a66272741c1fe1fddc190f718f24',
  areas: [
    { id: 'site', order: 7, icon: 'sliders', title: 'Site', summary: 'Approvals, theme', routes: ['/platform-settings'] },
    { id: 'operations', order: 6, icon: 'activity', title: 'Operations', summary: 'Operations, costs', routes: ['/operations', '/costs'] },
  ],
  providers: { cloudflare: { name: 'Cloudflare docs', badge: 'CF', tone: 'orange' }, bunny: { name: 'Bunny docs', badge: 'B', tone: 'orange' } },
  roles: { moderator: 'Moderators', admin: 'Admins', super_admin: 'Super admins' },
  pages: [overview, alerts, task, taskOnly, term, sameSlugAsArea],
};
const guide = indexGuide(bundle);

describe('the guide index', () => {
  it('finds pages by id, alias, tip id and badge id; an alias never shadows a real id', () => {
    assert.equal(findHelp(guide, 'costs.overview')?.page.id, 'costs.overview');
    assert.equal(findHelp(guide, 'costs.home')?.page.id, 'costs.overview');
    // costs.alerts is an alias of two pages: the first page that has it keeps it
    assert.equal(findHelp(guide, 'costs.alerts')?.page.id, 'costs.overview');
    assert.deepEqual(findHelp(guide, 'costs.overview.budget'), { page: overview, anchor: 'budget' });
    assert.deepEqual(findHelp(guide, 'badge.costs.estimate'), { page: overview, anchor: null });
    assert.equal(findHelp(guide, 'nope'), null);
  });

  it('keeps the areas in menu order', () => {
    assert.deepEqual(guide.areas.map((a) => a.id), ['operations', 'site']);
  });

  it('finds the article for an admin page by its longest route, page articles before task guides', () => {
    assert.equal(pageForRoute(guide, '/costs')?.id, 'costs.overview');
    assert.equal(pageForRoute(guide, '/costs/')?.id, 'costs.overview');
    assert.equal(pageForRoute(guide, '/costs/trend')?.id, 'costs.overview');
    assert.equal(pageForRoute(guide, '/costs/alerts')?.id, 'costs.alerts.page');
    assert.equal(pageForRoute(guide, '/costs/alerts?tab=x')?.id, 'costs.alerts.page');
    assert.equal(pageForRoute(guide, '/operations/jobs')?.id, 'task.jobs.retry', 'a task guide when no page article matches; its #hash is ignored');
    assert.equal(pageForRoute(guide, '/costsx'), null);
    assert.equal(pageForRoute(guide, '/users'), null);
    assert.equal(areaForRoute(guide, '/costs/alerts')?.id, 'operations');
    assert.equal(areaForRoute(guide, '/users'), null);
  });

  it('routes /help/<slug>: a wiki page wins over an area of the same name, then areas, then listings', () => {
    assert.equal(routeHelpSlug(guide, 'costs/overview')?.kind, 'page');
    const site = routeHelpSlug(guide, 'site');
    assert.equal(site?.kind === 'page' ? site.page.id : null, 'site.home');
    assert.equal(routeHelpSlug(guide, 'operations')?.kind, 'area');
    assert.deepEqual(routeHelpSlug(guide, 'glossary'), { kind: 'listing', listing: 'glossary' });
    assert.equal(routeHelpSlug(guide, 'constructor'), null, 'an object key is not a listing');
    assert.equal(routeHelpSlug(guide, 'nothing/here'), null);
    assert.deepEqual(listingPages(guide, 'tasks').map((p) => p.id), ['task.jobs.retry', 'task.costs.set-budget']);
  });
});

describe('a page, resolved for drawing', () => {
  const view = pageView(guide, overview);
  const flat = JSON.stringify(view.body);

  it('turns help links into /help hrefs with their section, and a link to a missing page into text', () => {
    assert.match(flat, /"kind":"term","href":"\/help\/glossary\/estimate","helpId":"term.estimate"/);
    assert.match(flat, /"kind":"page","href":"\/help\/costs\/overview#levels","helpId":"costs.overview"/, 'costs.alerts is the alias, with its own anchor');
    assert.match(flat, /"href":"\/help\/costs\/overview#budget","helpId":"costs.overview","anchor":"budget"/, 'a tip id opens its section');
    assert.ok(flat.includes('"gone"') && !flat.includes('nope.missing'));
  });

  it('keeps only safe links: admin paths on this admin, https elsewhere', () => {
    const hrefs: string[] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(walk);
      const rec = node as Record<string, unknown>;
      if (typeof rec.href === 'string') hrefs.push(rec.href);
      for (const value of Object.values(rec)) walk(value);
    };
    walk(view.body);
    assert.match(flat, /"kind":"admin","href":"\/costs\/alerts"/);
    assert.match(flat, /"kind":"external","href":"https:\/\/www.cloudflare.com\/"/);
    assert.ok(hrefs.every((h) => h.startsWith('/') || (h.startsWith('https://') && new URL(h).hostname === 'www.cloudflare.com')));
    assert.ok(flat.includes('"evil admin"') && flat.includes('"evil external"'), 'their text stays');
  });

  it('drops a citation without a number and marks the heading with its card', () => {
    assert.equal((flat.match(/"t":"ref"/g) ?? []).length, 1);
    const h = view.body.find((b): b is Extract<HelpBlock, { t: 'h' }> => b.t === 'h');
    assert.deepEqual(h?.tips, [{ id: 'costs.overview.budget', kind: 'card' }]);
  });

  it('places pictures that exist: after the introduction, or under their heading; never a bad hash', () => {
    const kinds = view.body.map((b) => (b.t === 'picture' ? `picture:${b.picture.id}` : b.t));
    assert.deepEqual(kinds, ['p', 'picture:top', 'h', 'picture:card', 'p', 'table']);
    assert.ok(!flat.includes('../'));
    assert.match(flat, /"desktop.dark":"\/api\/help\/pictures\/0123456789abcdef"/);
  });

  it('numbers the references, names their source, and drops a link that is not https', () => {
    assert.deepEqual(view.references.map((r) => [r.n, r.provider.name, r.display]), [
      [1, 'Cloudflare docs', 'developers.cloudflare.com/workers/platform/pricing'],
      [2, 'Bunny docs', 'docs.bunny.net/docs/stream-pricing'],
    ]);
  });

  it('lists See also once each, never itself or a page the copy lacks; roles by their names', () => {
    // costs.alerts is this page's own alias, costs.overview itself, missing.page absent, term.estimate twice
    assert.deepEqual(view.seeAlso.map((l) => l.id), ['term.estimate']);
    assert.deepEqual(view.backlinks.map((l) => l.href), ['/help/glossary/estimate']);
    assert.deepEqual(pageView(guide, term).roles, ['Moderators', 'Admins', 'Super admins']);
    assert.deepEqual(view.area, { id: 'operations', title: 'Operations', href: '/help/operations' });
    assert.equal(view.route, '/costs');
  });
});

describe('the help panel URL', () => {
  it('reads ?help=: empty is help for this page, an id with its section, junk is help for this page', () => {
    assert.deepEqual(parseHelpParam(null), { mode: 'closed' });
    assert.deepEqual(parseHelpParam(''), { mode: 'route' });
    assert.deepEqual(parseHelpParam('costs.overview'), { mode: 'id', id: 'costs.overview', anchor: null });
    assert.deepEqual(parseHelpParam('costs.overview#budget'), { mode: 'id', id: 'costs.overview', anchor: 'budget' });
    assert.deepEqual(parseHelpParam('costs.overview', '#budget'), { mode: 'id', id: 'costs.overview', anchor: 'budget' }, 'the design’s ?help=costs.overview#budget');
    assert.deepEqual(parseHelpParam('costs.overview#<b>'), { mode: 'id', id: 'costs.overview', anchor: null });
    assert.deepEqual(parseHelpParam('<script>'), { mode: 'route' });
  });

  it('writes it, keeping the page’s other parameters', () => {
    assert.equal(helpParamValue('costs.overview', 'budget'), 'costs.overview#budget');
    assert.equal(withHelpParam('https://admin.example/costs?tab=a#x', helpParamValue('costs.overview', 'budget')), '/costs?tab=a&help=costs.overview%23budget');
    assert.equal(withHelpParam('https://admin.example/costs?tab=a&help=x', null), '/costs?tab=a');
    assert.deepEqual(parseHelpParam(new URL(`https://a.example${withHelpParam('https://a.example/costs', 'costs.overview#budget')}`).searchParams.get('help')), { mode: 'id', id: 'costs.overview', anchor: 'budget' });
  });

  it('never hands the App Router its own state back, so useSearchParams sees ?help= (Back still closes)', () => {
    // A stand-in for window: the App Router marks its entries with __NA and syncs only calls without it
    const calls: { kind: string; data: Record<string, unknown> | null; url: string }[] = [];
    let state: Record<string, unknown> | null = { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: [] } };
    let href = 'https://admin.example/platform-settings?tab=a';
    const write = (kind: string) => (data: Record<string, unknown> | null, _: string, url: string) => {
      calls.push({ kind, data, url });
      state = { ...(data ?? {}), __NA: true };
      href = `https://admin.example${url}`;
    };
    const history = { get state() { return state; }, pushState: write('push'), replaceState: write('replace'), go: (n: number) => calls.push({ kind: `go ${n}`, data: null, url: '' }) };
    const g = globalThis as unknown as { window?: unknown };
    const before = g.window;
    g.window = { history, addEventListener() {}, get location() { return { href }; } };
    try {
      openHelp('');
      replaceHelp('platform.settings');
      openHelp('term.estimate');
      assert.equal(helpDepth(), 2);
      for (const c of calls) assert.equal(c.data?.__NA, undefined, `${c.kind} carried __NA`);
      assert.deepEqual(calls.map((c) => [c.kind, c.url, c.data]), [
        ['push', '/platform-settings?tab=a&help=', { aunHelpDepth: 1 }],
        ['replace', '/platform-settings?tab=a&help=platform.settings', { aunHelpDepth: 1 }],
        ['push', '/platform-settings?tab=a&help=term.estimate', { aunHelpDepth: 2 }],
      ]);
      closeHelp();
      assert.equal(calls.at(-1)?.kind, 'go -2');
    } finally {
      g.window = before;
    }
  });
});

describe('closing help opened from a shared link', () => {
  it('the header toggle unwinds related articles and removes help from the landing URL', () => {
    const linked = 'https://admin.example/costs?tab=a&help=costs.overview';
    const location = new URL(linked);
    const events = new EventTarget();
    const history = {
      state: {},
      pushState(data: object, _: string, url: string) {
        this.state = data;
        location.href = new URL(url, location).href;
      },
      replaceState(data: object, _: string, url: string) {
        this.state = data;
        location.href = new URL(url, location).href;
      },
      go(delta: number) {
        assert.equal(delta, -1);
        location.href = linked;
        this.state = {};
        events.dispatchEvent(new Event('popstate'));
      },
    };
    const g = globalThis as unknown as { window?: unknown };
    const before = g.window;
    g.window = { history, location, addEventListener: events.addEventListener.bind(events) };
    try {
      openHelp('term.estimate');
      assert.equal(location.searchParams.get('help'), 'term.estimate');
      toggleHelp(() => assert.fail('expected to close help'));
      assert.equal(location.href, 'https://admin.example/costs?tab=a');
    } finally {
      g.window = before;
    }
  });
});

describe('guide caches', () => {
  it('retries an unavailable panel result on reopen and reuses the recovered result', async () => {
    const cache = new Map();
    const key = 'en|route|/costs';
    assert.deepEqual(await readPanelResult(cache, key, async () => ({ state: 'unavailable' })), { state: 'unavailable' });
    const value = { state: 'page' as const, page: pageView(guide, overview), anchor: null, commit: guide.commit };
    assert.equal(await readPanelResult(cache, key, async () => value), value);
    assert.equal(await readPanelResult(cache, key, async () => assert.fail('expected a cache hit')), value);
  });

  it('rereads the pointer and bundle once after a sync switch, leaving the old cache key untouched', async () => {
    const pointer = (commit: string): HelpCopy => ({
      commit, commitDate: '', syncedAt: '', pages: 1, jobId: null, previous: null,
      bundles: { en: { sha256: commit, bytes: 1 }, ar: { sha256: commit, bytes: 1 } },
    });
    const copySignals: (AbortSignal | undefined)[] = [];
    const bundleSignals: (AbortSignal | undefined)[] = [];
    const result = await readGuide('en', async (signal) => {
      copySignals.push(signal);
      return pointer(signal ? 'new' : 'old');
    }, async (signal) => {
      bundleSignals.push(signal);
      return { ...bundle, commit: 'new' };
    });
    assert.equal(result.state === 'ready' && result.guide.commit, 'new');
    assert.equal(copySignals.length, 2);
    assert.equal(copySignals[0], undefined);
    assert.ok(copySignals[1] instanceof AbortSignal);
    assert.equal(bundleSignals.length, 2);
    assert.equal(bundleSignals[0], undefined);
    assert.equal(bundleSignals[1], copySignals[1]);
    let retries = 0;
    const mismatch = await readGuide('en', async () => pointer('old'), async () => {
      retries++;
      return { ...bundle, commit: 'new' };
    });
    assert.equal(mismatch.state, 'error');
    assert.equal(retries, 2);
  });
});

describe('the shared renderer', () => {
  const render = (blocks: HelpBlock[], locale: 'en' | 'ar', idPrefix?: string) =>
    renderToStaticMarkup(React.createElement(HelpContent, { blocks, locale, labels: helpContentLabels(createTranslator(locale)), idPrefix }) as never);
  const view = pageView(guide, overview);

  it('opens other sites in a new tab and says so; help links carry their id for the panel', () => {
    const html = render(view.body, 'en');
    assert.match(html, /href="https:\/\/www.cloudflare.com\/" target="_blank" rel="noopener noreferrer"/);
    assert.match(html, /\(opens in a new tab\)/);
    assert.match(html, /href="\/help\/glossary\/estimate" data-help-id="term.estimate"/);
    assert.match(html, /decoration-dotted/, 'a glossary term is dotted');
    assert.match(html, /Card on the page.*costs\.overview\.budget/s);
    assert.match(html, /<th scope="col" class="[^"]*text-end/);
  });

  it('writes Arabic digits in Arabic, and prefixes ids inside the panel', () => {
    const html = render(view.body, 'ar', 'help-panel-');
    assert.match(html, /href="#help-panel-ref-1"[^>]*>١</);
    assert.match(html, /id="help-panel-budget"/);
    assert.match(html, /بطاقة في الصفحة/);
    const refs = renderToStaticMarkup(React.createElement(HelpReferences, { references: view.references, locale: 'ar', title: 'المراجع', note: '', opensInNewTab: '(يُفتح في علامة تبويب جديدة)', idPrefix: 'help-panel-' }) as never);
    assert.match(refs, /id="help-panel-ref-2"/);
    assert.match(refs, /٢/);
    assert.ok(!/>\d</.test(refs), 'no 0–9 as a reference number');
  });

  it('shows each picture in light and dark, the phone version on a phone', () => {
    const html = render(view.body, 'en');
    assert.match(html, /class="help-pic-light"/);
    assert.match(html, /class="help-pic-dark"/);
    assert.match(html, /<source media="\(max-width: 767px\)" srcset="\/api\/help\/pictures\/fedcba9876543210"/i);
    assert.match(html, /alt="Costs"/);
  });
});
