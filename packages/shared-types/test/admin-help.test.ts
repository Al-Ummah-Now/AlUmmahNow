/**
 * The admin guide's synced copy (wiki AUN-ADMIN-HELP AH-22): the manifest and bundle checks the Help sync
 * job runs before an admin switches to a wiki copy, and the guide's URLs.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_HELP_USED_IDS, isSafeAdminPath, isSafeHelpUrl, unsafeHelpLinks, adminHelpHref, adminHelpKeys, adminHelpSlug, checkHelpBundles, checkHelpManifest, emptyHelpSyncProgress, helpBundleIds, HELP_SYNC_STEPS } from '../src/admin-help.ts';

const commit = 'a'.repeat(40);
const manifest = () => ({
  schema: 1,
  app: 'videos-admin',
  commit,
  commitDate: '2026-12-09T10:00:00Z',
  repo: 'Al-Ummah-Now/AlUmmahNowWiki',
  pages: 1,
  bundles: { en: { file: 'bundle.en.json', sha256: 'b'.repeat(64), bytes: 10 }, ar: { file: 'bundle.ar.json', sha256: 'c'.repeat(64), bytes: 10 } },
  pictures: { 'costs-overview.en.desktop.dark.webp': '0123456789abcdef' },
  ids: ['costs.overview'],
});
const page = (locale: string, extra: Record<string, unknown> = {}) => ({
  id: 'costs.overview',
  kind: 'page',
  area: 'operations',
  title: locale === 'en' ? 'Costs' : 'التكاليف',
  summary: 'x',
  path: `help/videos-admin/${locale}/costs/overview.md`,
  roles: ['super_admin'],
  aliases: ['costs'],
  badges: ['badge.costs.estimate'],
  tips: { 'costs.overview.budget': { anchor: 'budget', kind: 'card', text: 't', caution: null } },
  route: '/costs',
  updated: { sha: 'd'.repeat(40), date: '2026-12-09T10:00:00Z', pr: 12 },
  headings: [{ id: 'budget', level: 2, text: 'Budget' }],
  references: [{ id: 'cf-pricing', n: 1, provider: 'cloudflare', url: 'https://developers.cloudflare.com/workers/platform/pricing/', title: 'Pricing', why: null }],
  screenshots: [{ id: 'costs-overview', route: '/costs', anchor: null, focus: null, caption: null, files: { 'desktop.dark': { file: `pictures/costs-overview.${locale}.desktop.dark.webp`, hash: '0123456789abcdef' } } }],
  body: [{ t: 'h', level: 2, id: 'budget', c: ['Budget'] }, { t: 'p', c: ['See ', { t: 'b', c: ['this'] }, { t: 'ref', id: 'cf-pricing', n: 1 }] }],
  ...extra,
});
const bundle = (locale: string, pages = [page(locale)]) => ({ schema: 1, app: 'videos-admin', locale, commit, areas: [{ id: 'operations', title: 'Operations', routes: ['/costs'] }], providers: {}, roles: {}, pages });

describe('admin help copy', () => {
  it('accepts a good manifest and names what is wrong with a bad one', () => {
    assert.deepEqual(checkHelpManifest(manifest(), 'videos-admin'), []);
    assert.match(checkHelpManifest({ ...manifest(), schema: 2 }, 'videos-admin').join(), /format is 2/);
    assert.match(checkHelpManifest({ ...manifest(), commit: 'main' }, 'videos-admin').join(), /no wiki commit/);
    assert.match(checkHelpManifest({ ...manifest(), bundles: { en: manifest().bundles.en } }, 'videos-admin').join(), /no ar bundle/);
    assert.match(checkHelpManifest({ ...manifest(), pictures: { '../x.webp': '0123456789abcdef' } }, 'videos-admin').join(), /pictures/);
    assert.match(checkHelpManifest('nope', 'videos-admin').join(), /not a JSON object/);
  });

  it('collects pages, aliases, tips and badges as the ids a copy defines', () => {
    assert.deepEqual([...helpBundleIds(bundle('en') as never)].sort(), ['badge.costs.estimate', 'costs', 'costs.overview', 'costs.overview.budget']);
  });

  it('passes matching bundles and refuses missing ids, a language gap and another build', () => {
    const m = manifest();
    assert.deepEqual(checkHelpBundles({ en: bundle('en'), ar: bundle('ar') }, m, ['costs.overview.budget']), []);
    assert.match(checkHelpBundles({ en: bundle('en'), ar: bundle('ar') }, m, ['costs.overview.cloudflare']).join(), /missing from the wiki: costs\.overview\.cloudflare/);
    assert.match(checkHelpBundles({ en: bundle('en'), ar: bundle('ar', [page('ar', { badges: [] })]) }, m, []).join(), /only in English: badge\.costs\.estimate/);
    assert.match(checkHelpBundles({ en: { ...bundle('en'), commit: 'f'.repeat(40) }, ar: bundle('ar') }, m, []).join(), /another build/);
    assert.match(checkHelpBundles({ en: bundle('en', [page('en'), page('en')]), ar: bundle('ar') }, m, []).join(), /there twice/);
    assert.match(checkHelpBundles({ en: bundle('en', [page('en', { kind: 'tour' })]), ar: bundle('ar') }, m, []).join(), /unknown kind tour/);
    assert.match(checkHelpBundles({ en: bundle('en', [{ id: 'x' } as never]), ar: bundle('ar') }, m, []).join(), /missing its id, title or summary/);
  });

  it('refuses links the admin must not open: only https and paths on this admin', () => {
    assert.equal(isSafeHelpUrl('https://developers.cloudflare.com/queues/'), true);
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,x', 'http://example.com', '//evil.example', 'https://user:pw@example.com', 'https://exa mple.com', ' https://example.com', 'vbscript:x', 42]) assert.equal(isSafeHelpUrl(bad), false, String(bad));
    assert.equal(isSafeAdminPath('/costs?tab=trend#budget'), true);
    for (const bad of ['//evil.example', 'javascript:alert(1)', '/costs" onmouseover="x', '/a\\b', 'costs']) assert.equal(isSafeAdminPath(bad), false, bad);
    const body = [
      { t: 'p', c: ['See ', { t: 'link', to: 'external', url: 'javascript:alert(1)', c: ['this'] }] },
      { t: 'callout', kind: 'note', c: [{ t: 'ul', items: [{ c: [{ t: 'link', to: 'admin', path: '//evil.example', c: ['x'] }] }] }] },
      { t: 'table', align: [null], head: [['a']], rows: [[[{ t: 'link', to: 'external', url: 'https://ok.example', c: ['ok'] }]]] },
    ];
    assert.deepEqual(unsafeHelpLinks({ body, references: [{ id: 'r1', url: 'http://plain.example' }] }), ['javascript:alert(1)', '//evil.example', 'reference r1']);
    const m = manifest();
    assert.match(checkHelpBundles({ en: bundle('en', [page('en', { body })]), ar: bundle('ar') }, m, []).join(), /a link this admin will not open/);
  });

  it('refuses routes, paths, pictures and fields that are not what the wiki build writes', () => {
    const m = manifest();
    const bad = (extra: Record<string, unknown>) => checkHelpBundles({ en: bundle('en', [page('en', extra)]), ar: bundle('ar') }, m, []).join();
    assert.match(bad({ route: '//evil.example' }), /route is not a path on this admin/);
    assert.match(bad({ path: 'help/videos-admin/en/../../x.md' }), /wiki path/);
    assert.match(bad({ path: 'help/videos-admin/ar/costs/overview.md' }), /wiki path/);
    assert.match(bad({ updated: { sha: 'main', date: null, pr: null } }), /last update/);
    assert.match(bad({ updated: { sha: null, date: null, pr: -1 } }), /last update/);
    assert.match(bad({ aliases: 'costs' }), /lists of ids/);
    assert.match(bad({ badges: [{}] }), /lists of ids/);
    assert.match(bad({ screenshots: [{ id: 'x', route: 'javascript:alert(1)', files: {} }] }), /picture is malformed/);
    assert.match(bad({ screenshots: [{ id: 'x', route: '/costs', files: { 'desktop.dark': { file: 'pictures/x.webp', hash: 'zz' } } }] }), /picture is malformed/);
    assert.match(bad({ body: [{ t: 'script', c: [] }] }), /unknown block script/);
    assert.match(bad({ body: [{ t: 'p', c: [{ t: 'img', src: 'x' }] }] }), /unknown text node img/);
    assert.match(checkHelpBundles({ en: { ...bundle('en'), areas: [{ id: 'a', title: 'A', routes: ['//evil.example'] }] }, ar: bundle('ar') }, m, []).join(), /areas are malformed/);
  });

  it('never throws on hostile input: deep nesting, wrong types, cycles', () => {
    const m = manifest();
    let deep: unknown = ['x'];
    for (let i = 0; i < 100000; i++) deep = [{ t: 'b', c: deep }];
    let deepBlocks: unknown = [];
    for (let i = 0; i < 100000; i++) deepBlocks = [{ t: 'quote', c: deepBlocks }];
    const cyc: Record<string, unknown> = { t: 'b' };
    cyc.c = [cyc];
    for (const body of [[{ t: 'p', c: deep }], deepBlocks, [{ t: 'p', c: [cyc] }], 'body', [null], [{ t: 'ul', items: 'x' }], [{ t: 'table', head: 1, rows: 2, align: 3 }]]) {
      const out = checkHelpBundles({ en: bundle('en', [page('en', { body })]), ar: bundle('ar') }, m, []);
      assert.ok(out.length > 0, JSON.stringify(out));
    }
    for (const b of [null, 1, 'x', [], { pages: 'x' }, { pages: [1, 2] }]) assert.ok(checkHelpBundles({ en: b, ar: b } as never, m, []).length > 0);
    assert.match(checkHelpBundles({ en: bundle('en', [page('en', { body: deepBlocks })]), ar: bundle('ar') }, m, []).join(), /nested more than 32 deep/);
  });

  it('never throws on values whose toString throws, and takes no list for a word', () => {
    const evil = { toString: null, valueOf: null };
    assert.doesNotThrow(() => checkHelpManifest({ ...manifest(), schema: evil, app: evil }, 'videos-admin'));
    assert.match(checkHelpManifest({ ...manifest(), schema: evil }, 'videos-admin').join(), /format is an object/);
    assert.doesNotThrow(() => unsafeHelpLinks({ body: [{ t: evil }, { t: 'p', c: [{ t: 'link', to: 'external', url: evil, c: [] }] }], references: [{ id: evil, url: 'x' }] }));
    assert.deepEqual(unsafeHelpLinks({ body: [{ t: 'p', c: [{ t: 'link', to: 'external', url: evil, c: [] }] }] }), ['an object']);
    const m = manifest();
    const bad = (extra: Record<string, unknown>) => checkHelpBundles({ en: bundle('en', [page('en', extra)]), ar: bundle('ar') }, m, []).join();
    assert.doesNotThrow(() => bad({ kind: evil, body: [{ t: evil }, { t: 'p', c: [{ t: evil }] }] }));
    assert.match(bad({ kind: ['page'] }), /unknown kind a list/);
    assert.match(bad({ tips: { 'costs.overview.budget': { anchor: 'budget', kind: ['card'], text: 't' } } }), /tips are malformed/);
    assert.match(bad({ body: [{ t: 'callout', kind: ['note'], c: [] }] }), /callout has an unknown kind/);
    assert.match(bad({ body: [{ t: 'p', c: [{ t: 'badge', tone: ['info'], c: [] }] }] }), /badge has an unknown tone/);
  });

  it('checks providers, roles, the area and picture file names, and keeps the problem list short', () => {
    const m = manifest();
    const bad = (extra: Record<string, unknown>) => checkHelpBundles({ en: bundle('en', [page('en', extra)]), ar: bundle('ar') }, m, []).join();
    assert.match(checkHelpBundles({ en: { ...bundle('en'), providers: 'x' }, ar: bundle('ar') }, m, []).join(), /providers or roles are malformed/);
    assert.match(checkHelpBundles({ en: { ...bundle('en'), roles: null }, ar: bundle('ar') }, m, []).join(), /providers or roles are malformed/);
    assert.match(bad({ area: 7 }), /has no area/);
    assert.match(bad({ screenshots: [{ id: 'x', route: '/costs', files: { 'desktop.dark': { file: 'pictures/..webp', hash: '0123456789abcdef' } } }] }), /picture is malformed/);
    assert.match(bad({ screenshots: [{ id: 'x', route: '/costs', files: { 'desktop.dark': { file: 'pictures/x.webp', hash: '0123456789abcdef' } } }] }), /picture is malformed/);
    const noisy = Array.from({ length: 500 }, () => ({ t: 'p', c: [{ t: 'link', to: 'external', url: 'http://x.example', c: [] }] }));
    const out = checkHelpBundles({ en: bundle('en', [page('en', { body: noisy })]), ar: bundle('ar') }, m, []);
    assert.ok(out.length <= 21, String(out.length));
    const many = Array.from({ length: 300 }, (_, i) => page('en', { id: `p${i}`, kind: 'nope' }));
    assert.ok(checkHelpBundles({ en: bundle('en', many), ar: bundle('ar') }, m, []).length <= 21);
  });

  it('stays fast on wiki strings made to slow a regular expression down', () => {
    const m = manifest();
    const started = performance.now();
    const trap = `will not open (${'will not open ('.repeat(20000)}`;
    assert.deepEqual(unsafeHelpLinks({ body: [{ t: 'p', c: [{ t: 'link', to: 'external', url: trap, c: [] }] }] }), [trap.slice(0, 80)]);
    assert.match(checkHelpBundles({ en: bundle('en', [page('en', { path: `help/videos-admin/en/${'a/'.repeat(50000)}x` })]), ar: bundle('ar') }, m, []).join(), /wiki path/);
    assert.equal(adminHelpHref({ path: `help/x/en/${'.md'.repeat(50000)}` }).length > 0, true);
    assert.ok(performance.now() - started < 500, `${performance.now() - started} ms`);
    assert.equal(adminHelpHref({ path: 'help/videos-admin/ar/costs/overview.md' }, 'budget'), '/help/costs/overview#budget');
    assert.equal(adminHelpHref({ path: 'help/videos-admin/fr/costs.md' }), '/help/help/videos-admin/fr/costs.md');
    assert.equal(adminHelpHref({ path: 'help/videos-admin/en/.md' }), '/help/help/videos-admin/en/.md');
  });

  it('refuses a manifest with too many pictures, a wrong bundle file or bad scalars', () => {
    const pictures: Record<string, string> = {};
    for (let i = 0; i < 2001; i++) pictures[`p${i}.en.desktop.dark.webp`] = '0123456789abcdef';
    assert.match(checkHelpManifest({ ...manifest(), pictures }, 'videos-admin').join(), /2001 pictures; at most 2000/);
    assert.match(checkHelpManifest({ ...manifest(), bundles: { ...manifest().bundles, en: { ...manifest().bundles.en, file: '../secret.json' } } }, 'videos-admin').join(), /no en bundle/);
    assert.match(checkHelpManifest({ ...manifest(), pictures: { 'a.en.desktop.dark.webp': 'NOTAHASH' } }, 'videos-admin').join(), /pictures wrongly/);
    assert.match(checkHelpManifest({ ...manifest(), pages: '1' }, 'videos-admin').join(), /page count/);
    assert.match(checkHelpManifest({ ...manifest(), commitDate: 'yesterday' }, 'videos-admin').join(), /commit date/);
    assert.match(checkHelpManifest({ ...manifest(), ids: 'x' }, 'videos-admin').join(), /id list/);
  });

  it('keeps the R2 keys, the steps and the URLs stable', () => {
    const k = adminHelpKeys('videos-admin');
    assert.equal(k.current, 'help/videos-admin/current.json');
    assert.equal(k.bundle(commit, 'ar'), `help/videos-admin/copies/${commit}/bundle.ar.json`);
    assert.equal(k.picture('0123456789abcdef'), 'help/videos-admin/pictures/0123456789abcdef.webp');
    assert.deepEqual([...HELP_SYNC_STEPS], ['manifest', 'download', 'check', 'pictures', 'switch']);
    assert.deepEqual(emptyHelpSyncProgress('videos-admin', null).steps.map((s) => s.state), ['pending', 'pending', 'pending', 'pending', 'pending']);
    assert.equal(adminHelpHref({ path: 'help/videos-admin/ar/costs/overview.md' }, 'budget'), '/help/costs/overview#budget');
    assert.equal(adminHelpSlug({ path: 'help/videos-admin/en/runbooks/cost-collector.md' }), 'runbooks/cost-collector');
  });

  it('lists the help ids the admin code uses', () => {
    assert.ok((ADMIN_HELP_USED_IDS['videos-admin'] ?? []).includes('platform.qaf.apiKey'));
  });
});
