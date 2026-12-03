import { test, expect } from '@playwright/test';
import { applyTheme, LANGS, measureText, MODES, mockApi, signIn, THEMES, waitForApp } from './harness';

/**
 * THEME-SETTINGS-NAV: the account settings tabs (SettingsTabNav, `account-settings-nav`) are readable
 * on every page that shows them, in every built-in theme, light and dark, English and Arabic. The
 * active tab and the others are measured from the rendered pixels (harness `measureText`), each at
 * least 4.5:1. The nav paints tabs.bg, the surface its text colours are tuned against; a glass panel
 * there dropped the active "Privacy" tab to 4.48:1 in Zujaj dark.
 */
const SETTINGS_PAGES = [
  { id: 'account', path: '/settings' },
  { id: 'profile', path: '/profile/edit' },
  { id: 'public-profile', path: '/settings/public-profile' },
  { id: 'upload-defaults', path: '/settings/upload-defaults', feature: true },
  { id: 'channel-invites', path: '/settings/channel-invites' },
  { id: 'tier', path: '/settings/tier' },
  { id: 'billing', path: '/settings/billing', feature: true },
  { id: 'privacy', path: '/settings/privacy' },
] as const satisfies ReadonlyArray<{ id: string; path: string; feature?: boolean }>;

const NAV = '[data-testid="account-settings-nav"]';

for (const entry of SETTINGS_PAGES) {
  for (const lang of LANGS) {
    test(`settings nav on ${entry.id} ${lang}: readable in every theme`, async ({ page, context, baseURL }, info) => {
      test.setTimeout(240_000);
      await signIn(context, baseURL!);
      await mockApi(page);
      // Answers the mock API has no shape for (Settings' notification panel, Settings › Tier): "not
      // available", which those pages show as such; the tabs above them are what is measured here
      await page.route(/\/api\/(notifications\/settings|me\/tier)(\?.*)?$/, (route) =>
        route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ success: false, error: { code: 'NOT_FOUND' } }) }));
      await page.goto(`/${lang}${entry.path}`);
      await waitForApp(page);
      if ('feature' in entry && entry.feature) {
        // A section behind a feature the mock API leaves off shows "not found", with no tabs to measure
        // (or has no tab of its own: upload-defaults while uploads are off)
        const shown = await page.locator(`${NAV} [aria-current="page"]`).waitFor({ timeout: 15_000 }).then(() => true, () => false);
        test.skip(!shown, `${entry.path} is turned off for this account`);
      }
      await expect(page.locator(NAV)).toBeVisible({ timeout: 60_000 });
      await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation-duration:0s!important;animation-delay:0s!important}' });
      const findings: string[] = [];
      const rows: string[] = [];
      for (const theme of THEMES) {
        for (const mode of MODES) {
          await applyTheme(page, theme, mode);
          await page.mouse.move(0, 0);
          await page.waitForTimeout(250);
          await page.locator(NAV).screenshot({ path: info.outputPath(`nav-${entry.id}-${theme}-${mode}-${lang}.png`) });
          const texts = await measureText(page, NAV);
          const active = await page.locator(`${NAV} [aria-current="page"]`).allInnerTexts();
          expect(texts.length, `${theme} ${mode}: no tab text measured`).toBeGreaterThan(0);
          const isActive = (t: { text: string }) => active.some((a) => a.trim() === t.text.trim());
          const min = (list: typeof texts) => (list.length ? Math.min(...list.map((t) => t.ratio)).toFixed(2) : '-');
          rows.push(`${theme} ${mode}: active ${min(texts.filter(isActive))}:1, others ${min(texts.filter((t) => !isActive(t)))}:1`);
          for (const t of texts) {
            if (t.ratio < 4.5) findings.push(`${theme} ${mode}: ${t.ratio}:1 ${t.fg} on ${t.bg} "${t.text}" (${t.selector})`);
          }
        }
      }
      console.log(`[settings-nav] ${info.project.name} ${entry.id} ${lang}\n  ${rows.join('\n  ')}`);
      expect(findings, `low contrast in the settings tabs on ${entry.id} (${lang}):\n${findings.join('\n')}`).toEqual([]);
    });
  }
}
