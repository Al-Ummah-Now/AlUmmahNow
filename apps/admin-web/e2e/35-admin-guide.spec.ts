/**
 * The admin guide from the wiki (wiki AUN-ADMIN-HELP "The full admin guide", M2): the help home, an
 * article, and help beside the page (the header button, F1, the panel, Back and Esc, links inside it, the
 * phone sheet from the Menu), in English and Arabic, with axe on each.
 *
 * Local stack only: the spec puts its own synced copy (two languages, three pages) in the stack's
 * global_settings bucket, as the Help sync job would, and puts back whatever copy was there before. The
 * copy is global, so it runs in the shared-state project. No wiki, no GitHub: nothing leaves the machine.
 */
import { createHash } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { LOCAL_STACK, RUN_TAG, storageStatePath } from './support/env';
import { expectDirection, expectNoAxeViolations, horizontalOverflow, setPreferences } from './support/ui';
import { stackR2 } from './support/local-stack';

const BUCKET = 'global-settings';
const CURRENT = 'help/videos-admin/current.json';
/** A commit id of this run's own (40 hex), so its copy's keys are its own */
const COMMIT = createHash('sha1').update(`e2e-admin-guide-${RUN_TAG}`).digest('hex');
const bundleKey = (locale: 'en' | 'ar') => `help/videos-admin/copies/${COMMIT}/bundle.${locale}.json`;

type Lang = 'en' | 'ar';
const T = {
  en: {
    areas: { operations: ['Operations', 'Operations, jobs, costs'], site: ['Site', 'Platform settings'] },
    costs: { title: 'Costs: Overview', short: 'Overview', intro: 'The Overview tab of Costs. Every figure carries its source, such as an', term: 'estimate', budget: 'Budget', budgetText: 'Month to date against the monthly budget.', ref: 'Workers pricing' },
    term: { title: 'Estimate', text: 'We counted the usage ourselves and priced it at list price.' },
    settings: { title: 'Platform settings', text: 'Site-wide behaviour.', heading: 'Max download requests per day' },
    roles: { moderator: 'Moderators', admin: 'Admins', super_admin: 'Super admins' },
    provider: 'Cloudflare docs',
  },
  ar: {
    areas: { operations: ['التشغيل', 'العمليات والمهام والتكاليف'], site: ['الموقع', 'إعدادات المنصة'] },
    costs: { title: 'التكاليف: نظرة عامة', short: 'نظرة عامة', intro: 'تبويب نظرة عامة في التكاليف. لكل رقم مصدره، مثل', term: 'التقدير', budget: 'الميزانية', budgetText: 'الشهر حتى اليوم مقابل الميزانية الشهرية.', ref: 'أسعار Workers' },
    term: { title: 'تقدير', text: 'عددنا الاستخدام بأنفسنا وسعّرناه بسعر القائمة.' },
    settings: { title: 'إعدادات المنصة', text: 'سلوك الموقع كله.', heading: 'أقصى عدد لطلبات التنزيل يوميًا' },
    roles: { moderator: 'مشرفو المحتوى', admin: 'المشرفون', super_admin: 'المشرفون العامّون' },
    provider: 'وثائق Cloudflare',
  },
} as const;

function bundle(locale: Lang) {
  const t = T[locale];
  const base = { short: null, feature: null, job: null, parent: null, order: null, aliases: [], badges: [], see_also: [], backlinks: [], updated: { sha: COMMIT, date: '2026-12-09T22:20:01-05:00', pr: 395 }, tips: {}, references: [], screenshots: [], headings: [] };
  return {
    schema: 1,
    app: 'videos-admin',
    locale,
    commit: COMMIT,
    areas: [
      { id: 'operations', order: 6, icon: 'activity', title: t.areas.operations[0], summary: t.areas.operations[1], routes: ['/operations', '/costs'] },
      { id: 'site', order: 7, icon: 'sliders', title: t.areas.site[0], summary: t.areas.site[1], routes: ['/platform-settings'] },
    ],
    providers: { cloudflare: { name: t.provider, badge: 'CF', tone: 'orange' } },
    roles: t.roles,
    pages: [
      {
        ...base, id: 'costs.overview', kind: 'page', area: 'operations', title: t.costs.title, short: t.costs.short, summary: t.costs.budgetText, route: '/costs', roles: ['admin', 'super_admin'],
        path: `help/videos-admin/${locale}/costs/overview.md`, see_also: ['term.estimate'],
        headings: [{ id: 'budget', level: 2, text: t.costs.budget }],
        tips: { 'costs.overview.budget': { anchor: 'budget', kind: 'card', text: t.costs.budgetText, caution: null } },
        references: [{ id: 'cf-workers-pricing', n: 1, provider: 'cloudflare', url: 'https://developers.cloudflare.com/workers/platform/pricing/', title: t.costs.ref, why: null }],
        body: [
          { t: 'p', c: [`${t.costs.intro} `, { t: 'link', to: 'term', id: 'term.estimate', anchor: null, c: [t.costs.term] }, '.', { t: 'ref', id: 'cf-workers-pricing', n: 1 }] },
          { t: 'h', level: 2, id: 'budget', c: [t.costs.budget] },
          { t: 'p', c: [t.costs.budgetText] },
        ],
      },
      {
        ...base, id: 'term.estimate', kind: 'glossary', area: 'operations', title: t.term.title, summary: t.term.text, route: null, roles: ['moderator', 'admin', 'super_admin'],
        path: `help/videos-admin/${locale}/glossary/estimate.md`, backlinks: ['costs.overview'], badges: ['badge.costs.estimate'],
        body: [{ t: 'p', c: [t.term.text] }],
      },
      {
        ...base, id: 'platform.settings', kind: 'page', area: 'site', title: t.settings.title, summary: t.settings.text, route: '/platform-settings', roles: ['moderator', 'admin', 'super_admin'],
        path: `help/videos-admin/${locale}/platform-settings.md`,
        headings: [{ id: 'downloads-per-day', level: 2, text: t.settings.heading }],
        tips: { 'platform.downloads.perDay': { anchor: 'downloads-per-day', kind: 'setting', text: t.settings.text, caution: null } },
        body: [{ t: 'p', c: [t.settings.text] }, { t: 'h', level: 2, id: 'downloads-per-day', c: [t.settings.heading] }, { t: 'p', c: [t.settings.text] }],
      },
    ],
  };
}

let before: unknown;
let replaced = false;

async function put(key: string, body: unknown) {
  const res = await stackR2('PUT', BUCKET, key, body);
  expect(res.ok, `R2 PUT ${key}`).toBe(true);
}

async function open(page: Page, path: string, locale: Lang, theme: 'light' | 'dark' = 'dark') {
  await setPreferences(page, { locale, theme });
  await page.goto(path);
  await expectDirection(page, locale);
}

test.describe('the admin guide from the wiki', () => {
  test.skip(!LOCAL_STACK, 'seeds a help copy in the local stack’s R2');
  test.describe.configure({ mode: 'serial' });
  test.use({ storageState: storageStatePath('admin') });

  test.beforeAll(async () => {
    const res = await stackR2('GET', BUCKET, CURRENT);
    if (res.status !== 404 && !res.ok) throw new Error(`R2 GET ${CURRENT} returned ${res.status}`);
    before = res.status === 404 ? undefined : await res.json();
    const pointer: Record<string, unknown> = { schema: 1, app: 'videos-admin', commit: COMMIT, commitDate: '2026-12-09T22:20:01-05:00', syncedAt: new Date().toISOString(), jobId: null, pages: 3, pictures: {}, previous: null, bundles: {} };
    for (const locale of ['en', 'ar'] as const) {
      const b = bundle(locale);
      const text = JSON.stringify(b);
      await put(bundleKey(locale), b);
      (pointer.bundles as Record<string, unknown>)[locale] = { key: bundleKey(locale), sha256: createHash('sha256').update(text).digest('hex'), bytes: text.length };
    }
    await put(CURRENT, pointer);
    replaced = true;
  });

  test.afterAll(async () => {
    if (!replaced) return;
    if (before !== undefined) await put(CURRENT, before);
    else expect((await stackR2('DELETE', BUCKET, CURRENT)).ok).toBe(true);
    for (const locale of ['en', 'ar'] as const) expect((await stackR2('DELETE', BUCKET, bundleKey(locale))).ok).toBe(true);
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`home and article (${locale})`, async ({ page }) => {
      const t = T[locale];
      await open(page, '/help', locale);
      await expect(page.getByTestId('admin-help')).toHaveAttribute('data-commit', COMMIT);
      await expect(page.getByTestId('help-area-card')).toHaveCount(2);
      await expect(page.locator('[data-area="operations"]')).toContainText(t.areas.operations[0]);
      await expect(page.getByTestId('help-quick').locator('[data-quick="glossary"]')).toBeVisible();
      await expectNoAxeViolations(page, `help home ${locale}`);

      await page.locator('[data-area="operations"] a').click();
      await expect(page).toHaveURL(/\/help\/operations$/);
      await page.getByRole('link', { name: t.costs.title }).click();
      await expect(page).toHaveURL(/\/help\/costs\/overview$/);
      const article = page.getByTestId('help-article');
      await expect(article.getByRole('heading', { level: 1 })).toHaveText(t.costs.title);
      await expect(article.getByTestId('help-kind')).toHaveAttribute('data-kind', 'page');
      await expect(article.getByTestId('help-tip-on-page')).toContainText('costs.overview.budget');
      await expect(page.getByTestId('help-page-info').getByTestId('help-roles')).toHaveText(locale === 'ar' ? `${t.roles.admin}، ${t.roles.super_admin}` : `${t.roles.admin}, ${t.roles.super_admin}`);
      // References open the provider in a new tab and say so
      const ref = page.getByTestId('help-reference').getByRole('link');
      await expect(ref).toHaveAttribute('target', '_blank');
      await expect(ref).toHaveAttribute('rel', /noopener/);
      await expect(page.getByTestId('help-references')).toContainText(t.provider);
      await expect(page.getByTestId('help-edit')).toHaveAttribute('href', `https://github.com/Al-Ummah-Now/AlUmmahNowWiki/edit/main/help/videos-admin/${locale}/costs/overview.md`);
      // The date and the wiki change number in the reader's digits (the commit stays as written)
      if (locale === 'ar') await expect(page.getByTestId('help-updated')).not.toContainText(/[0-9]/);
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
      await expectNoAxeViolations(page, `help article ${locale}`);

      // A glossary link goes to its article
      await article.getByRole('link', { name: t.costs.term }).first().click();
      await expect(page).toHaveURL(/\/help\/glossary\/estimate$/);
      await expect(page.getByTestId('help-links-links-here')).toContainText(t.costs.title);
    });

    test(`help beside the page (${locale})`, async ({ page, isMobile }) => {
      test.skip(!!isMobile, 'the phone sheet has its own test');
      const t = T[locale];
      await open(page, '/costs', locale);
      const button = page.getByTestId('help-open');
      await button.click();
      const panel = page.getByTestId('help-panel');
      await expect(panel).toHaveAttribute('data-state', 'page');
      await expect(panel).toHaveAttribute('role', 'complementary');
      await expect(page).toHaveURL(/[?&]help=costs\.overview(&|$)/);
      await expect(panel.getByRole('heading', { level: 2, name: t.costs.title })).toBeFocused();
      await expect(button).toHaveAttribute('aria-expanded', 'true');
      // Arabic opens from the left, English from the right; the page moves over and stays usable
      const box = (await panel.boundingBox())!;
      const width = page.viewportSize()!.width;
      if (locale === 'ar') expect(box.x).toBeLessThan(2);
      else expect(box.x + box.width).toBeGreaterThan(width - 2);
      await expect(page.locator('html')).toHaveAttribute('data-help-panel', 'open');
      await expectNoAxeViolations(page, `help panel ${locale}`);

      // A help link opens in the panel; Back returns to the article, then closes the panel
      await panel.getByRole('link', { name: t.costs.term }).first().click();
      await expect(panel).toHaveAttribute('data-help-id', 'term.estimate');
      await expect(page).toHaveURL(/\/costs\?help=term\.estimate/);
      await page.getByTestId('help-panel-back').click();
      await expect(panel).toHaveAttribute('data-help-id', 'costs.overview');

      // Esc closes it and gives focus back to the button
      await page.keyboard.press('Escape');
      await expect(panel).toHaveCount(0);
      await expect(page).toHaveURL(/\/costs$/);
      await expect(button).toBeFocused();
      await expect(page.locator('html')).not.toHaveAttribute('data-help-panel', 'open');

      // F1 opens it again; a card's tip id opens its section
      await page.keyboard.press('F1');
      await expect(panel).toHaveAttribute('data-help-id', 'costs.overview');
      await page.keyboard.press('Escape');
      await page.goto('/costs?help=costs.overview.budget');
      await expect(panel).toHaveAttribute('data-help-id', 'costs.overview');
      await expect(panel.locator('#help-panel-budget')).toBeInViewport();
      await page.getByTestId('help-panel-full').click();
      await expect(page).toHaveURL(/\/help\/costs\/overview$/);
      await expect(panel).toHaveCount(0);
    });
  }

  test('a page without an article lists its area; an unknown id says so', async ({ page, isMobile }) => {
    test.skip(!!isMobile, 'desktop panel');
    await open(page, '/operations?help=', 'en');
    const panel = page.getByTestId('help-panel');
    await expect(panel).toHaveAttribute('data-state', 'no-article');
    await expect(panel.getByTestId('help-links-related')).toContainText('Costs: Overview');
    await page.goto('/costs?help=nothing.here');
    await expect(panel).toHaveAttribute('data-state', 'unknown');
  });

  test('the phone sheet from the Menu (ar)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, '/costs', 'ar', 'light');
    await page.getByTestId('nav-open').click();
    await page.getByTestId('help-open-menu').click();
    const panel = page.getByTestId('help-panel');
    await expect(panel).toHaveAttribute('role', 'dialog');
    await expect(panel).toHaveAttribute('aria-modal', 'true');
    await expect(page.locator('[inert] #main-content')).toHaveCount(1);
    await expect(panel).toHaveAttribute('data-help-id', 'costs.overview');
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
    await expect(panel.locator('#help-panel-title')).toBeFocused();
    await expectNoAxeViolations(page, 'help sheet ar');
    await page.getByTestId('help-panel-close').click();
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId('nav-open')).toBeFocused();

    // Reopen the same guide through the header. Closing must honor the new opener.
    await page.setViewportSize({ width: 1440, height: 900 });
    const headerHelp = page.getByTestId('help-open');
    await headerHelp.click();
    await expect(panel.locator('#help-panel-title')).toBeFocused();
    await page.getByTestId('help-panel-close').click();
    await expect(headerHelp).toBeFocused();
  });

  test('the built-in settings links still land on their section', async ({ page }) => {
    await open(page, '/help/platform-settings#downloads-per-day', 'en');
    await expect(page.getByTestId('help-article')).toHaveAttribute('data-help-id', 'platform.settings');
    await expect(page.locator('#downloads-per-day')).toBeInViewport();
  });
});
