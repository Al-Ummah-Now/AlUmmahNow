/** Shared helpers for the Studio release specs. */
import { expect, test } from '@playwright/test';
import { apiFetch, createProfile, expectHydrated, menuTrigger, signUpOnWeb, type Locale, type WebUser } from './web-session';
import { target } from './targets';
import { grantCreatorTier } from './creator-tier';
import type { Page } from '@playwright/test';
import { fetchRetry } from './net';

/**
 * PR checks run against QA, which follows main, so a Studio spec can run before
 * its pages are deployed. Skip with a reason until /studio answers there.
 */
export async function skipUntilStudioDeployed(): Promise<void> {
  const res = await fetchRetry(`${target().web}/en/studio`, { redirect: 'manual' });
  test.skip(res.status === 404, 'Studio is not deployed to this environment yet');
}

/**
 * After the spec changed the account behind the app's back (profile, tier and
 * channel made through the API), loads the home page and waits until the header
 * has loaded that session (its account menu shows), so the next page.goto starts
 * from a settled page. The post-sign-up redirect itself is waited for by
 * signUpOnWeb (web-session.ts settleSignIn).
 */
export async function settleSession(page: Page, locale: Locale = 'en', channelId?: string): Promise<void> {
  // A channel made through the API reaches the web session when the header (re)loads the
  // session's channels on a page load; Studio's /studio/go resolves from the session
  const sessionChannel = () =>
    page.evaluate(async () => ((await (await fetch('/api/auth/token', { credentials: 'same-origin' })).json()) as { channelId?: string | null }).channelId ?? null);
  await expect(async () => {
    await page.goto(`${target().web}/${locale}`);
    await expect(menuTrigger(page)).toBeVisible({ timeout: 30000 });
    if (channelId) await expect.poll(sessionChannel, { message: 'the new channel is not in the web session yet', timeout: 10000 }).toBe(channelId);
  }).toPass({ timeout: 90000 });
}

export async function studioOwner(page: Page, prefix: string, locale: Locale = 'en'): Promise<{ user: WebUser; channelId: string }> {
  const user = await signUpOnWeb(page, prefix, locale);
  await createProfile(user);
  // Channels and uploads are by invitation (creator tiers)
  await grantCreatorTier(user);
  const res = await apiFetch(user, '/api/channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Release Studio ${Date.now().toString(36)}`, description: 'Created by the release E2E suite', isMain: true }),
  });
  const text = await res.text();
  expect(res.status, `POST /api/channels: ${text}`).toBeLessThan(300);
  const channelId = (JSON.parse(text) as { result?: { channel?: { id?: string } } }).result?.channel?.id;
  expect(channelId, 'channel create returned no id').toBeTruthy();
  await settleSession(page, locale, channelId as string);
  return { user, channelId: channelId as string };
}

/** A video record on the channel (upload started, no bytes sent): it lists under Processing. */
export async function studioDraftRecord(user: WebUser, channelId: string, title: string): Promise<string> {
  const res = await apiFetch(user, '/api/videos/upload/initiate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', channelId },
    body: JSON.stringify({ title, description: 'Created by the release E2E suite', isPublic: false, fileSize: 1024, mimeType: 'video/mp4' }),
  });
  const text = await res.text();
  expect(res.status, `POST /api/videos/upload/initiate: ${text}`).toBeLessThan(300);
  const id = (JSON.parse(text) as { result?: { videoId?: string } }).result?.videoId;
  expect(id, 'upload initiate returned no video id').toBeTruthy();
  return id as string;
}

/**
 * Studio Videos' one filter bar (2026-12-15, docs/studio/VIDEO-FILTERS.md): one Filter menu holds the
 * status (All by default) and every filter; the bar's data-status is the list shown. Waits for
 * hydration first: a click before React attaches the menu is lost (WebKit).
 */
export function studioStatusMenu(page: Page) {
  return page.getByTestId('studio-videos-filter-bar');
}

/**
 * Desktop holds the filters in the Filter menu; a phone (< 768 px) in one Filters sheet. Waits for
 * hydration of the control it found, and answers which one it is.
 */
async function filterControl(page: Page): Promise<'menu' | 'sheet'> {
  const add = page.getByTestId('studio-filter-add');
  const toggle = page.getByTestId('studio-videos-filters-toggle');
  // Both are in the page; the one this width shows is the visible one
  await expect.poll(async () => (await add.isVisible()) || (await toggle.isVisible()), { timeout: 30_000, message: 'no Filter control shown' }).toBe(true);
  if (await add.isVisible()) {
    await expectHydrated(add);
    return 'menu';
  }
  await expectHydrated(toggle);
  return 'sheet';
}

/** Opens the phone's Filters sheet (once). */
async function openSheet(page: Page): Promise<void> {
  const sheet = page.getByTestId('studio-videos-filter-sheet');
  if (await sheet.isVisible()) return;
  await page.getByTestId('studio-videos-filters-toggle').click();
  await expect(sheet).toBeVisible();
}

/** Closes the phone's Filters sheet with its "Show videos" button. */
async function closeSheet(page: Page): Promise<void> {
  await page.getByTestId('studio-sheet-done').click();
  await expect(page.getByTestId('studio-videos-filter-sheet')).toBeHidden();
}

/**
 * Opens the statuses and returns one status (it shows its count): Filter → Status on desktop, the
 * Filters sheet's Status group on a phone (the sheet stays open).
 */
export async function openStudioStatus(page: Page, status: string) {
  if ((await filterControl(page)) === 'sheet') {
    await openSheet(page);
    return page.getByTestId(`studio-sheet-status-${status}`);
  }
  await page.getByTestId('studio-filter-add').click();
  await page.getByTestId('studio-filter-status').click();
  return page.getByTestId(`studio-status-${status}`);
}

/** Shows one status (picking the one already shown would turn it off, so it is skipped). */
export async function pickStudioStatus(page: Page, status: string): Promise<void> {
  const bar = studioStatusMenu(page);
  const control = await filterControl(page);
  if ((await bar.getAttribute('data-status')) === status) return;
  await (await openStudioStatus(page, status)).click();
  if (control === 'sheet') await closeSheet(page);
  await expect(bar).toHaveAttribute('data-status', status);
}

/** Sets or clears the "Has title suggestion" filter: the Filter menu or its chip's ×, or the phone's sheet. */
async function setTitleSuggestionFilter(page: Page, on: boolean): Promise<void> {
  if ((await filterControl(page)) === 'sheet') {
    await openSheet(page);
    const choice = page.getByTestId('studio-sheet-hasTitleSuggestion');
    if ((await choice.getAttribute('aria-pressed')) !== String(on)) await choice.click();
    await expect(choice).toHaveAttribute('aria-pressed', String(on));
    await closeSheet(page);
    return;
  }
  if (on) {
    await page.getByTestId('studio-filter-add').click();
    await page.getByTestId('studio-has-caption-title').click();
  } else {
    await page.getByTestId('studio-filter-remove-hasTitleSuggestion').click();
  }
}

/** Adds the "Has title suggestion" filter. */
export async function addTitleSuggestionFilter(page: Page): Promise<void> {
  await setTitleSuggestionFilter(page, true);
}

/** Removes the "Has title suggestion" filter. */
export async function removeTitleSuggestionFilter(page: Page): Promise<void> {
  await setTitleSuggestionFilter(page, false);
}

/** Presses one of the Videos page's actions: an icon of its bar, or on a narrow screen an entry of its More menu. */
export async function studioAction(page: Page, testId: string): Promise<void> {
  const action = page.getByTestId(testId);
  const more = page.getByTestId('studio-bulk-bar-more');
  await expect(action.or(more).first()).toBeVisible();
  if (!(await action.isVisible())) await more.click();
  await action.click();
}
