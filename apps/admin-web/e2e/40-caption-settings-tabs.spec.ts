/**
 * Captions & translation split into tabs (owner 2026-12-20: "why is this page not split into tabs?"): Budget & usage ·
 * Transcription · Translation · Titles & descriptions · Quran editions · History, each its own route under the area's
 * tab bar (components/PageTabs.tsx, like Costs and Newsletter).
 * - each tab opens from its link; Back, Forward and a reload keep it;
 * - links to a section of the old one-page address (`#deepl-key` from an Errors item, `?focus=caption-deepl` from
 *   Related settings, the feature registry's `#inline`) open the tab that holds the section and focus it;
 * - Related settings on Transcription link to Operations › Captions jobs;
 * - an edit on one tab survives a trip to other tabs and carries the unsaved mark; a reload drops it.
 * en and ar. It never saves, so it needs no shared state. The phone row (390 px, both languages) is TABS-05 in
 * 32-page-tabs.spec.ts.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { storageStatePath } from './support/env';
import { expectDirection, setPreferences } from './support/ui';

test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' } });

const TABS = ['budget', 'transcription', 'translation', 'deepl-key', 'titles', 'quran', 'history'] as const;
type Tab = (typeof TABS)[number];
const href = (tab: Tab) => (tab === 'budget' ? '/captions-settings' : `/captions-settings/${tab}`);

async function expectTab(page: Page, tab: Tab) {
  await expect(page).toHaveURL((url) => url.pathname === href(tab));
  await expect(page.getByTestId('caption-settings')).toHaveAttribute('data-tab', tab);
  const strip = page.getByTestId('captions-tabs');
  await expect(strip).not.toHaveAttribute('data-measuring', /.*/);
  await expect(strip.locator('[aria-current="page"]')).toHaveCount(1);
}

/** Press a tab, in the row or under More */
async function pressTab(page: Page, tab: Tab) {
  const inRow = page.getByTestId(`captions-tab-${tab}`);
  if (await inRow.isVisible()) await inRow.click();
  else {
    await page.getByTestId('captions-tabs-more').click();
    await page.getByTestId(`captions-tabs-menu-${tab}`).click();
  }
  await expectTab(page, tab);
}

for (const locale of ['en', 'ar'] as const) {
  test.describe(`caption settings tabs (${locale})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await setPreferences(page, { locale, theme: 'dark' });
    });

    test(`CAPTABS-01 every tab is its own route; Back, Forward and a reload keep it (${locale})`, async ({ page }) => {
      await page.goto('/captions-settings');
      await expectTab(page, 'budget');
      await expectDirection(page, locale);
      await expect(page.getByTestId('captions-tabs')).toHaveRole('navigation');
      await expect(page.getByTestId('caption-budget-headline')).toBeVisible();
      await expect(page.getByTestId('translation-usage')).toBeVisible();
      for (const tab of TABS.slice(1)) await pressTab(page, tab);
      // Only the tab's own sections are on the page
      await expect(page.getByTestId('caption-budget-headline')).toHaveCount(0);
      await page.goBack();
      await expectTab(page, 'quran');
      await expect(page.getByTestId('quran-editions')).toBeVisible();
      await page.goForward();
      await expectTab(page, 'history');
      await page.goto('/captions-settings/translation');
      await page.reload();
      await expectTab(page, 'translation');
      await expect(page.getByTestId('translation-language-cap')).toBeVisible();
      await expect(page.getByTestId('transcription-auto')).toHaveCount(0);
      // The DeepL key has its own tab (its own Save key, Test key and Remove): a page ends at its Save
      await expect(page.getByTestId('deepl-key')).toHaveCount(0);
      await pressTab(page, 'deepl-key');
      await expect(page.getByTestId('deepl-key')).toBeVisible();
    });

    test(`CAPTABS-04 every tab ends at its Save: nothing renders below it (${locale})`, async ({ page }) => {
      for (const tab of TABS) {
        await page.goto(tab === 'budget' ? '/captions-settings' : `/captions-settings/${tab}`);
        await expectTab(page, tab);
        const after = await page.getByTestId('caption-settings').evaluate((root) => {
          const bars = root.querySelectorAll('[data-save-bar]');
          if (bars.length === 0) return [];
          if (bars.length > 1) return [`${bars.length} Save rows`];
          const bar = bars[0]!;
          const allowed = '[role="status"], [role="alert"], [aria-live], [popover], [hidden], [aria-hidden="true"]';
          const out: string[] = [];
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (!(bar.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) || bar.contains(node)) continue;
            const el = node instanceof Element ? node : node.parentElement!;
            if (el.closest(allowed)) continue;
            if (node.nodeType === Node.TEXT_NODE ? node.textContent!.trim() : el.matches('a[href], button, input, select, textarea')) out.push(el.outerHTML.slice(0, 80));
          }
          return out;
        });
        expect(after, `${tab}: below Save`).toEqual([]);
      }
      // The 30-day usage is above the budget form
      await page.goto('/captions-settings');
      const usage = await page.getByTestId('translation-usage').boundingBox();
      const save = await page.getByTestId('caption-settings-save').boundingBox();
      expect(usage!.y).toBeLessThan(save!.y);
    });

    test(`CAPTABS-02 links to a section of the old one-page address open its tab and focus it (${locale})`, async ({ page }) => {
      // An Errors page item the processor raised before the split
      await page.goto('/captions-settings#deepl-key');
      await expectTab(page, 'deepl-key');
      await expect(page).toHaveURL(/\/captions-settings\/deepl-key\?focus=deepl-key#deepl-key$/);
      await expect(page.locator('#deepl-key')).toBeFocused();
      // A Related settings link from before the split (?focus= survives sign-in): sent on by the server
      await page.goto('/captions-settings?focus=caption-deepl');
      await expectTab(page, 'translation');
      await expect(page.locator('#caption-deepl')).toBeFocused();
      // The feature registry's older name for the titles section
      await page.goto('/captions-settings#inline');
      await expectTab(page, 'titles');
      await expect(page.locator('#caption-inline')).toBeVisible();
      // Sections of the first tab stay there
      await page.goto('/captions-settings?focus=caption-budget#caption-budget');
      await expectTab(page, 'budget');
      await expect(page.locator('#caption-budget')).toBeFocused();
      // Transcription links to Operations › Captions jobs (and its jobs page links back)
      await page.goto('/captions-settings/transcription');
      const jobs = page.getByTestId('related-settings-caption-transcription').locator('[data-testid="related-setting-link"][data-target="operations-caption-jobs"]');
      await expect(jobs).toHaveAttribute('href', '/operations/caption-jobs?focus=caption-jobs-summary#caption-jobs-summary');
      await jobs.click();
      await expect(page).toHaveURL(/\/operations\/caption-jobs/);
      await expect(page.getByTestId('related-settings-operations-caption-jobs').locator('[data-target="caption-transcription"]')).toHaveAttribute('href', '/captions-settings/transcription?focus=caption-transcription#caption-transcription');
    });

    test(`CAPTABS-03 an edit survives a trip to other tabs with the unsaved mark; nothing is saved (${locale})`, async ({ page }) => {
      await page.goto('/captions-settings/transcription');
      await expectTab(page, 'transcription');
      const auto = page.getByTestId('transcription-auto');
      const before = await auto.isChecked();
      await expect(page.locator('[data-testid^="caption-settings-unsaved-"]')).toHaveCount(0);
      // Pressed by its label, as people do. Not the 16 px box itself: in Arabic WebKit puts the page's
      // scrollbar on the left, and Playwright's WebKit checks the click point without taking it off
      // (the point lands one scrollbar width to the right). The box sits at the card's inner right
      // edge, so the check saw the card's padding and the click never went (main, run 50693748914).
      // The label is the checkbox's own: pressing it still has to turn the checkbox over.
      await page.locator('label').filter({ has: auto }).click();
      await expect(auto).toBeChecked({ checked: !before });
      await expect(page.getByTestId('caption-settings-unsaved-transcription')).toBeVisible();
      await pressTab(page, 'translation');
      await expect(page.getByTestId('caption-settings-saves-other-tabs')).toBeVisible();
      await pressTab(page, 'history');
      await pressTab(page, 'transcription');
      await expect(page.getByTestId('transcription-auto')).toBeChecked({ checked: !before });
      await expect(page.getByTestId('caption-settings-unsaved-transcription')).toBeVisible();
      // Never saved: a reload reads the stored settings again
      await page.reload();
      await expectTab(page, 'transcription');
      await expect(page.getByTestId('transcription-auto')).toBeChecked({ checked: before });
      await expect(page.locator('[data-testid^="caption-settings-unsaved-"]')).toHaveCount(0);
    });
  });
}
