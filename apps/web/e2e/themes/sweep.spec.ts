import { expect, test } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { AxeBuilder } from '@axe-core/playwright';
import { applyTheme, LANGS, measureText, MODES, mockApi, signIn, THEMES } from './harness';
import { drawerOpener } from '../test-utils/navigation';

/**
 * Audit sweep (SWEEP=1): pages and overlays x themes x modes x languages. Fails on every text under
 * 4.5:1 (rendered pixels), every axe colour-contrast node and every overlay that did not open, and
 * writes them with their pictures to test-results-themes/sweep/.
 */
test.skip(!process.env.SWEEP, 'audit run only: SWEEP=1');

interface Step { name: string; path: string; open?: (page: import('@playwright/test').Page) => Promise<void>; root?: string }
const STEPS: Step[] = [
  { name: 'home', path: '' },
  { name: 'search', path: '/search?q=test' },
  { name: 'explore', path: '/explore' },
  { name: 'library', path: '/library' },
  { name: 'history', path: '/history' },
  { name: 'notifications-page', path: '/notifications' },
  { name: 'settings', path: '/settings' },
  { name: 'studio', path: '/studio' },
  { name: 'upload', path: '/upload' },
  { name: 'channels', path: '/channels' },
  { name: 'contact', path: '/contact' },
  { name: 'account-menu', path: '', open: async (p) => { await p.getByTestId('nav-menu-trigger').first().click(); }, root: '.ah' },
  { name: 'notifications-menu', path: '', open: async (p) => { await p.getByTestId('notification-bell').click(); }, root: '[data-testid=notification-dropdown]' },
  { name: 'side-nav', path: '', open: async (p) => { await drawerOpener(p).click(); }, root: '[data-testid=side-nav]' },
  { name: 'search-suggest', path: '', open: async (p) => {
    // Phone: open the search sheet once (it stays open across theme changes)
    const open = p.getByTestId('header-search-open');
    if (!(await p.getByTestId('header-search-sheet').isVisible()) && (await open.isVisible())) await open.click({ timeout: 5000 });
    // Phone: the sheet's own field; desktop: the header's (only one of them is shown)
    await p.locator('.ah input[type=search]:visible, [data-testid=header-search-sheet] input:visible').first().fill('qur', { timeout: 5000 });
    await p.waitForTimeout(600);
  }, root: 'body' },
];

for (const step of STEPS) {
  for (const lang of LANGS) {
    test(`sweep ${step.name} ${lang}`, async ({ page, context, baseURL }, info) => {
      test.setTimeout(240_000);
      await signIn(context, baseURL!);
      await mockApi(page);
      await page.goto(`/${lang}${step.path}`);
      await page.waitForLoadState('networkidle').catch(() => {});
      const dir = `test-results-themes/sweep/${info.project.name}`;
      mkdirSync(dir, { recursive: true });
      const findings: unknown[] = [];
      for (const theme of THEMES) {
        for (const mode of MODES) {
          await applyTheme(page, theme, mode);
          if (step.open) {
            await page.keyboard.press('Escape');
            await step.open(page).catch((e) => findings.push({ theme, mode, error: String(e).slice(0, 120) }));
          }
          await page.mouse.move(0, 0);
          await page.waitForTimeout(250);
          const shot = `${dir}/${step.name}-${theme}-${mode}-${lang}.png`;
          await page.screenshot({ path: shot });
          const root = step.root ?? 'body';
          for (const t of await measureText(page, root)) if (t.ratio < 4.5) findings.push({ theme, mode, kind: 'pixels', ...t, shot });
          const axe = await new AxeBuilder({ page }).include(root).withRules(['color-contrast']).analyze();
          for (const v of axe.violations) for (const n of v.nodes) findings.push({ theme, mode, kind: 'axe', target: n.target.join(' '), summary: n.failureSummary?.split('\n').slice(1).join(' ').slice(0, 200), html: n.html.slice(0, 120), shot });
        }
      }
      writeFileSync(`${dir}/${step.name}-${lang}.json`, JSON.stringify(findings, null, 1));
      expect(findings).toEqual([]);
    });
  }
}
