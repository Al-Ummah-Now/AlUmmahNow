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
  builtAt: '2026-12-09T10:01:00Z',
  repo: 'Al-Ummah-Now/AlUmmahNowWiki',
  pages: 1,
  bundles: { en: { file: 'bundle.en.json', sha256: 'b'.repeat(64), bytes: 10 }, ar: { file: 'bundle.ar.json', sha256: 'c'.repeat(64), bytes: 10 } },
  pictures: { 'costs-overview.en.desktop.dark.webp': '0123456789abcdef' },
  ids: ['costs.overview'],
});
const page = (locale: string, extra: Record<string, unknown> = {}) => ({
  id: 'costs.overview',
  kind: 'page',
  title: locale === 'en' ? 'Costs' : 'التكاليف',
  summary: 'x',
  path: `help/videos-admin/${locale}/costs/overview.md`,
  roles: ['super_admin'],
  aliases: ['costs'],
  badges: ['badge.costs.estimate'],
  tips: { 'costs.overview.budget': { anchor: 'budget', kind: 'card', text: 't', caution: null } },
  headings: [],
  body: [],
  ...extra,
});
const bundle = (locale: string, pages = [page(locale)]) => ({ schema: 1, app: 'videos-admin', locale, commit, areas: [{ id: 'operations' }], providers: {}, roles: {}, pages });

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
    assert.match(checkHelpBundles({ en: bundle('en', [{ id: 'x' } as never]), ar: bundle('ar') }, m, []).join(), /missing a field/);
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
    assert.match(checkHelpBundles({ en: bundle('en', [page('en', { body })]), ar: bundle('ar') }, m, []).join(), /links this admin will not open/);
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
