import { expect, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { onLocalStack, test } from './builders';
import { CONTROL, internal, readSettings, removeChannelOverride, writeSettings } from './media-providers';
import { openStudioStatus, pickStudioStatus } from './studio';
import { target } from './targets';
import { apiFetch, expectHydrated, signInAgain, type WebUser } from './web-session';

test.use({ trace: 'off', video: 'off' });

/*
 * Self-contained, as every release spec (the WebKit suite runs from a standalone copy of e2e/release
 * with only @playwright/test installed, so @al-ummah/shared-types does not resolve there). The few
 * strings this spec checks, copied from shared-types: STUDIO_EN / STUDIO_AR .videos.reprocess
 * (i18n-studio.ts) and originalManifestKey (media-delivery.ts). The chrome/firefox runs compare them
 * with the rendered page, so a wording change there fails here until this copy follows it.
 */
const REPROCESS_TEXT = {
  en: {
    queued: 'Queued for processing.',
    cooldown: 'Please wait a few minutes before trying again.',
    team_review: 'The retry limit was reached. We’ve flagged this for our team to review.',
    reasons: {
      attempt_timeout: 'Processing took too long and stopped.',
      container_stopped: 'Our processing service stopped before the video was ready.',
      container_restarted: 'Our processing service restarted before the video was ready.',
    },
  },
  ar: {
    queued: 'أُضيف إلى قائمة انتظار المعالجة.',
    reasons: {
      attempt_timeout: 'استغرقت المعالجة وقتًا طويلًا فتوقفت.',
    },
  },
} as const;
const originalManifestKey = (videoId: string) => `src/${videoId}/manifest.json`;

const failedText = REPROCESS_TEXT.en;

async function failTranscode(id: string, error: string) {
  const record = await fetch(`${CONTROL}/__stack/r2/videos/${id}`);
  expect(record.ok).toBe(true);
  const { r2 } = await record.json() as { r2: { jobId: string } };
  const event = await internal('/events', {
    method: 'POST',
    body: JSON.stringify({ type: 'failed', videoId: id, jobId: r2.jobId, final: true, attempt: 3, error, at: new Date().toISOString() }),
  });
  expect(event.ok, await event.clone().text()).toBe(true);
  expect(await event.json()).toMatchObject({ result: { applied: true } });
}

async function retry(user: WebUser, channelId: string, videoId: string) {
  return apiFetch(user, `/api/channels/${channelId}/content/reprocess`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoId }),
  });
}

async function ageAttempts(videoId: string) {
  expect(videoId).toMatch(/^[0-9a-f-]+$/i);
  const response = await fetch(`${CONTROL}/__stack/d1/al-ummah-now-search`, {
    method: 'POST',
    body: `UPDATE studio_reprocess_attempts SET attempted_at = attempted_at - 360000 WHERE video_id = '${videoId}'`,
  });
  expect(response.ok, await response.clone().text()).toBe(true);
}

const list = (locale: string, channelId: string, status: string) =>
  `${target().web}/${locale}/studio/${channelId}/content/videos?status=${status}`;
const editor = (locale: string, channelId: string, videoId: string) =>
  `${target().web}/${locale}/studio/${channelId}/content/videos/${videoId}/edit`;
const rowFor = (page: Page, title: string) => page.getByTestId('studio-video-row').filter({ hasText: title });

async function capture(
  browser: Browser, state: Awaited<ReturnType<BrowserContext['storageState']>>, info: TestInfo,
  channelId: string, videoId: string, kind: 'failed' | 'queued',
) {
  const dir = process.env.STUDIO_REPROCESS_SCREENSHOTS;
  if (!dir) return;
  for (const locale of ['en', 'ar'] as const) {
    const text = REPROCESS_TEXT[locale];
    for (const device of ['desktop', 'phone'] as const) {
      const phone = device === 'phone';
      const width = phone ? 390 : 1440;
      const context = await browser.newContext({
        storageState: state, colorScheme: 'dark', isMobile: phone, hasTouch: phone,
        deviceScaleFactor: 1, viewport: { width, height: phone ? 844 : 960 },
        proxy: info.project.use.proxy, ignoreHTTPSErrors: true,
      });
      try {
        const page = await context.newPage();
        const png = async (name: string) => {
          await expect(page.locator('html')).toHaveClass(/dark/);
          await page.evaluate(() => document.fonts.ready);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
          await page.screenshot({ path: `${dir}/${locale}-${device}-${name}.png`, animations: 'disabled', fullPage: name.endsWith('-list') });
        };
        if (kind === 'queued') {
          await page.goto(list(locale, channelId, 'processing'));
          await expect(page.getByTestId('studio-video-transcode')).toHaveText(text.queued);
          await png('queued-list');
          continue;
        }
        await page.goto(list(locale, channelId, 'failed'));
        await expect(page.getByTestId('studio-video-reprocess')).toHaveCount(2);
        await expect(page.getByTestId('studio-video-issue').filter({ hasText: text.reasons.attempt_timeout })).toBeVisible();
        await png('failed-list');
        const bulk = page.getByTestId('studio-reprocess-all');
        await expectHydrated(bulk);
        await bulk.click();
        await expect(page.getByTestId('studio-confirm-reprocess')).toBeVisible();
        await png('bulk-confirm');
        await page.goto(editor(locale, channelId, videoId));
        await expect(page.getByTestId('studio-edit-processing-failed')).toContainText(text.reasons.attempt_timeout);
        await png('failed-editor');
      } finally {
        await context.close();
      }
    }
  }
}

test('recover a failed video from Studio, honor retry limits, and queue the rest of a channel', async ({ page: signUpPage, browser, ownData }, info) => {
  test.skip(!onLocalStack(), 'uses the isolated local stack and simulated transcode events');
  test.setTimeout(360_000);
  const owner = await ownData.createUser(signUpPage, 'studio-reprocess');
  await ownData.grantCreator(owner);
  const channelId = await ownData.createChannel(owner, { name: 'Studio processing', isMain: true });
  // Sign in again on a fresh page, as DataScope.createCreator does: the sign-up document's session
  // refresh can reload its URL in WebKit while the sign-in opens that same URL ("interrupted by
  // another navigation").
  const context = signUpPage.context();
  await signUpPage.close();
  const page = await context.newPage();
  const user = await signInAgain(page, owner.email);

  const before = await readSettings();
  try {
    await writeSettings({ ...before, channels: { ...before.channels, [channelId]: { ingest: ['r2'], strategy: 'priority', order: ['r2'] } } });
    const upload = (title: string) => ownData.createVideo(user, channelId, { title, isPublic: false, waitReady: false });
    const first = await upload('Evening reflections');
    const second = await upload('The Friday lesson');
    const missing = await upload('Community questions');
    for (const [video, titleAr] of [[first, 'تأملات مسائية'], [second, 'درس الجمعة'], [missing, 'أسئلة المجتمع']] as const) {
      const updated = await apiFetch(user, `/api/videos/${video.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', channelId },
        body: JSON.stringify({ titleLocalized: { en: video.title, ar: titleAr } }),
      });
      expect(updated.ok, await updated.clone().text()).toBe(true);
    }
    await failTranscode(first.id, 'attempt_timeout');
    await failTranscode(second.id, 'container start failed: the container exited');
    await failTranscode(missing.id, 'source_missing');
    const removeManifest = await fetch(`${CONTROL}/__stack/r2/al-ummah-now-media-originals/${originalManifestKey(missing.id)}`, { method: 'DELETE' });
    expect(removeManifest.ok).toBe(true);

    // A signed-in viewer still has no authority over another channel.
    const visitorContext = await browser.newContext({ proxy: info.project.use.proxy, ignoreHTTPSErrors: true });
    try {
      const viewer = await ownData.createUser(await visitorContext.newPage(), 'studio-reprocess-viewer');
      expect((await retry(viewer, channelId, first.id)).status).toBe(403);
    } finally {
      await visitorContext.close();
    }

    await page.context().addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
    const state = await page.context().storageState();
    await page.goto(list('en', channelId, 'failed'));
    await expect(rowFor(page, first.title).getByTestId('studio-video-issue')).toHaveText(failedText.reasons.attempt_timeout);
    await expect(rowFor(page, missing.title).getByTestId('studio-video-action-retryUpload')).toBeVisible();
    await expect(rowFor(page, missing.title).getByTestId('studio-video-reprocess')).toHaveCount(0);
    await capture(browser, state, info, channelId, first.id, 'failed');

    // The existing admin action puts the video in Processing even though uploadStatus stayed failed.
    const admin = await internal('/retry', { method: 'POST', body: JSON.stringify({ ids: [first.id], onlyFailed: true }) });
    expect(await admin.json()).toMatchObject({ result: { results: [{ videoId: first.id, queued: true }] } });
    await expect(rowFor(page, first.title)).toHaveCount(0, { timeout: 30_000 });
    await expect(await openStudioStatus(page, 'failed')).toHaveText('Failed (2)');
    await page.getByTestId('studio-status-processing').click();
    const queued = rowFor(page, first.title);
    await expect(queued.getByTestId('studio-video-transcode')).toHaveText(failedText.queued);
    await expect(queued.getByTestId('studio-video-issue')).toHaveCount(0);
    await capture(browser, state, info, channelId, first.id, 'queued');

    await failTranscode(first.id, 'container_stopped');
    await page.goto(editor('en', channelId, first.id));
    await expect(page.getByTestId('studio-edit-processing-failed')).toContainText(failedText.reasons.container_stopped);
    const editRetry = page.getByTestId('studio-edit-reprocess');
    await expectHydrated(editRetry);
    await editRetry.click();
    await expect(page.getByTestId('studio-edit-processing')).toHaveText(failedText.queued);
    await failTranscode(first.id, 'container_restarted');
    await expect(page.getByTestId('studio-edit-processing-failed')).toContainText(failedText.reasons.container_restarted, { timeout: 30_000 });
    await editRetry.click();
    await expect(page.getByText(failedText.cooldown)).toBeVisible();

    for (let i = 0; i < 2; i++) {
      await ageAttempts(first.id);
      const response = await retry(user, channelId, first.id);
      expect(await response.json()).toMatchObject({ result: { results: [{ videoId: first.id, outcome: 'queued' }] } });
      await failTranscode(first.id, 'attempt_timeout');
    }
    await editRetry.click();
    await expect(page.getByText(failedText.team_review)).toBeVisible();

    let flaggedRetry: { path: string; body: { videoId: string; studioChannelId: string } } | undefined;
    await expect.poll(async () => {
      expect(first.id).toMatch(/^[0-9a-f-]+$/i);
      const response = await fetch(`${CONTROL}/__stack/d1/al-ummah-now-reports`, {
        method: 'POST',
        body: `SELECT retry_json FROM error_actions WHERE item_id = '${first.id}' AND title = 'Creator reached the video processing retry limit'`,
      });
      if (!response.ok) return null;
      const { results } = await response.json() as { results: Array<{ retry_json: string }> };
      flaggedRetry = results[0]?.retry_json ? JSON.parse(results[0].retry_json) : undefined;
      return flaggedRetry;
    }).toMatchObject({ path: '/internal/media/retry', body: { videoId: first.id, studioChannelId: channelId } });

    await page.goto(list('en', channelId, 'failed'));
    const bulk = page.getByTestId('studio-reprocess-all');
    await expectHydrated(bulk);
    await bulk.click();
    const dialog = page.getByTestId('studio-confirm-reprocess');
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('studio-confirm-reprocess-confirm').click();
    await expect(rowFor(page, second.title)).toHaveCount(0);
    await expect(rowFor(page, first.title)).toBeVisible();
    await expect(rowFor(page, missing.title)).toBeVisible();
    const succeeded = await fetch(`${CONTROL}/__fake/media/transcode/${second.id}`, { method: 'POST' });
    expect(succeeded.ok, await succeeded.clone().text()).toBe(true);
    await pickStudioStatus(page, 'published');
    await expect(rowFor(page, second.title)).toBeVisible();
    const staffRetry = await internal('/retry', { method: 'POST', body: JSON.stringify(flaggedRetry?.body) });
    expect(await staffRetry.json()).toMatchObject({ result: { results: [{ videoId: first.id, queued: true }] } });
  } finally {
    await removeChannelOverride(channelId);
  }
});
