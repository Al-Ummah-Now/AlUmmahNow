/**
 * Owner rule (2026-12-20): "ON ALL PAGES, IF YOU HAVE SAVE UNDER A SECTION THEN THAT IS THE END OF THAT PAGE."
 * - SEP-01 walks every admin page with a Save and checks that it has one, with nothing below it;
 * - SEP-02 the old one-page addresses open the tab that now holds their section.
 * - SEP-03 opens the editors those pages keep in a dialog: each dialog has one Save, at its end.
 * It never saves. With SAVE_ENDS_PAGE_REVIEW_SHOTS set: frames of each page, en and ar, desktop and phone.
 */
import type { Page } from '@playwright/test';
import { belowSave, dialogFrame, saveFrames, sideways } from '../../web/e2e/release/save-ends-page-rule';
import { test, expect } from './support/fixtures';
import { readTokens } from './support/api';
import { LOCAL_STACK, VIDEOS_API_URL, accounts, storageStatePath } from './support/env';
import { setPreferences } from './support/ui';

const SHOTS = process.env.SAVE_ENDS_PAGE_REVIEW_SHOTS;

test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' }, timezoneId: 'America/New_York' });

/** [frame name, path]: the pages that have a Save, and the tabs split off from them */
const PAGES: [string, string][] = [
  ['platform-limits', '/platform-settings'], ['platform-retention', '/platform-settings/retention'], ['platform-notifications', '/platform-settings/notifications'],
  ['platform-integrations', '/platform-settings/integrations'], ['platform-credentials', '/platform-settings/credentials'],
  ['discovery-pins', '/discovery'], ['discovery-featured', '/discovery/featured'], ['discovery-home', '/discovery/home'],
  ['discovery-channels', '/discovery/channels'], ['discovery-exclusions', '/discovery/exclusions'], ['discovery-history', '/discovery/history'],
  ['ads-campaigns', '/ads'], ['ads-sponsors', '/ads/sponsors'], ['ads-places', '/ads/places'], ['ads-refused', '/ads/refused'], ['ads-history', '/ads/history'], ['ads-new', '/ads/new'],
  ['live-settings', '/live-streaming'], ['live-overrides', '/live-streaming/overrides'], ['live-sessions', '/live-streaming/sessions'],
  ['live-comparison', '/live-streaming/comparison'], ['live-history', '/live-streaming/history'],
  ['social-settings', '/social'], ['social-credentials', '/social/credentials'], ['social-accounts', '/social/accounts'], ['social-activity', '/social/activity'], ['social-history', '/social/history'],
  ['status-incidents', '/status'], ['status-new', '/status/new'], ['status-checks', '/status/checks'], ['status-subscriptions', '/status/subscriptions'], ['status-webhooks', '/status/webhooks'],
  ['costs-fixed', '/costs/fixed'], ['costs-alerts', '/costs/alerts'], ['costs-connections', '/costs/connections'], ['costs-rates', '/costs/rates'],
  ['media-providers', '/media/providers'], ['media-troubleshooting', '/media/troubleshooting'], ['media-backfill', '/media/backfill'],
  ['operations-databases', '/operations/d1'], ['operations-jobs', '/operations/jobs'], ['operations-agents', '/operations/agents'],
  ['age-rules', '/age-rules'], ['categories', '/categories'], ['category-suggestions', '/category-suggestions'], ['translations', '/translations'], ['tiers', '/tiers'],
  ['sites', '/sites'], ['app-config', '/app-config'], ['mobile-apps', '/mobile-apps'], ['release-notes', '/release-notes'],
  ['newsletter', '/newsletter'], ['newsletter-issue', '/newsletter?issue=new'], ['invite', '/users/invites/new'], ['email-template', '/settings/emails/creator_invite'],
  ['payments-providers', '/payments'], ['payments-prices', '/payments?tab=prices'], ['payments-tax', '/payments?tab=tax'], ['payments-subscriptions', '/payments?tab=subscriptions'],
  ['review-alerts', '/review-alerts'], ['comments-settings', '/comments/settings'], ['moderation-review-settings', '/moderation/review/settings'], ['moderation-ai-settings', '/moderation/ai/settings'], ['moderation-csam', '/moderation/csam'],
  ['site-theme', '/site-theme'], ['approvals', '/approvals'], ['features', '/features'],
];

/** The page has settled: its heading shows, its tab bar is measured and no list is loading */
async function ready(page: Page) {
  await expect(page.locator('#main-content h1').first()).toBeVisible({ timeout: 30_000 });
  // The 404 page has nothing below a Save either
  await expect(page.getByTestId('not-found')).toHaveCount(0);
  await expect(page.locator('[data-measuring]')).toHaveCount(0);
  await expect(page.locator('#main-content [aria-busy="true"]:visible')).toHaveCount(0, { timeout: 30_000 });
}

/** The account a token is for */
const userIdOf = (token: string) => {
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { sub?: string; properties?: { id?: string } };
  return claims.properties?.id ?? String(claims.sub ?? '');
};

test.describe('a page ends at its Save', () => {
  test.skip(({ isMobile }) => isMobile, 'the phone layout is set per test');

  // The user page needs a videos profile: the run's super admin gets one (409: another worker made it)
  test.beforeAll(async () => {
    const res = await fetch(`${VIDEOS_API_URL}/api/profiles`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readTokens().superadmin}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: accounts.superadmin.email, userName: `e2e_sep_${crypto.randomUUID().slice(0, 8)}`, displayName: 'Save ends page E2E', timezone: 'UTC' }),
    });
    expect([200, 201, 409], `POST /api/profiles: ${await res.text()}`).toContain(res.status);
  });

  for (const locale of ['en', 'ar'] as const) {
    for (const [layout, viewport] of [['desktop', { width: 1440, height: 960 }], ['phone', { width: 390, height: 844 }]] as const) {
      test(`SEP-01 one Save per page and nothing below it (${locale}, ${layout})`, async ({ page }) => {
        test.setTimeout(600_000);
        await page.setViewportSize(viewport);
        await setPreferences(page, { locale, theme: 'dark' });
        const pages = [...PAGES];
        pages.push(['user', `/users/${encodeURIComponent(userIdOf(readTokens().superadmin))}`]);
        for (const [name, path] of pages) {
          await page.goto(path);
          await ready(page);
          // Releases, its first tab, has no Save
          if (name === 'app-config') await page.getByTestId('app-config-tab-flags').click();
          const { problems } = await belowSave(page);
          expect.soft(problems, `${path} (${locale}, ${layout})`).toEqual([]);
          expect.soft(await sideways(page), `${path} (${locale}, ${layout}) is wider than the screen`).toBe(0);
          if (SHOTS) await saveFrames(page, SHOTS, `admin-${name}-${locale}-${layout}`);
        }
      });
    }
  }

  for (const [locale, layout, viewport] of [['en', 'desktop', { width: 1440, height: 960 }], ['ar', 'phone', { width: 390, height: 844 }]] as const) {
    test(`SEP-03 an editor in a dialog ends at its Save (${locale}, ${layout})`, async ({ page }) => {
      test.setTimeout(600_000);
      await page.setViewportSize(viewport);
      await setPreferences(page, { locale, theme: 'dark' });
      for (const [name, path] of PAGES) {
        await page.goto(path);
        await ready(page);
        const openers = page.locator('#main-content button[aria-haspopup="dialog"][data-testid$="-open"]:enabled');
        for (const id of (await openers.evaluateAll((all) => all.filter((el) => el.checkVisibility()).map((el) => el.getAttribute('data-testid')!))).slice(0, 3)) {
          await page.getByTestId(id).first().click();
          const dialog = page.locator('dialog[open]').last();
          await expect(dialog).toBeVisible();
          const { saves, problems } = await belowSave(page, 'dialog');
          expect.soft(problems, `${path} ${id} (${locale}, ${layout})`).toEqual([]);
          if (saves && SHOTS) await dialogFrame(page, SHOTS, `admin-${name}-${id}-${locale}-${layout}`);
          await page.keyboard.press('Escape');
          await expect(dialog).toBeHidden();
        }
      }
    });
  }

  test('SEP-02 links to a section of the old one-page addresses open its tab', async ({ page }) => {
    test.skip(!LOCAL_STACK, 'the addresses need the build under test');
    for (const [from, to] of [
      ['/platform-settings?focus=youtube-import#youtube-import', /\/platform-settings\/integrations\?focus=youtube-import#youtube-import$/],
      ['/platform-settings#youtube-import', /\/platform-settings\/integrations(\?focus=youtube-import)?#youtube-import$/],
      ['/costs/settings?focus=rates#rates', /\/costs\/rates\?focus=rates#rates$/],
    ] as const) {
      await page.goto(from);
      await page.waitForURL(to);
      await expect(page.locator(new URL(page.url()).hash)).toBeVisible();
    }
  });
});
