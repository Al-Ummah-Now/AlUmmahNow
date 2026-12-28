/**
 * A comment on a community post that a moderator hid from its report is shown again, end to end: visitors stop seeing
 * it, the report page and the AI moderation page both offer to show it, and once shown visitors read it again. The
 * audit log names both.
 *
 * Local stack only (it writes one AI check of the comment). RESTORE_COMMENT_REVIEW_SHOTS=<dir> also writes review pictures.
 */
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { adminApi, readTokens } from './support/api';
import { LOCAL_STACK, RUN_ID, RUN_TAG, VIDEOS_API_URL, accounts } from './support/env';
import { stackSql } from './support/local-stack';
import { getAccessToken } from './support/oauth';
import { createRunUser, createVideosProfile } from './support/profiles';
import { horizontalOverflow, setPreferences, waitForHydration } from './support/ui';

const SHOTS = process.env.RESTORE_COMMENT_REVIEW_SHOTS;
const REPORTS_DB = 'al-ummah-now-reports';
const TEXT = `E2E a comment to look at again & <ok> ${RUN_TAG}`;
const SIGNAL = `sig-e2e-restore-${RUN_TAG}`.replace(/[^A-Za-z0-9_-]/g, '-');
const state = { channelId: '', postId: '', commentId: '' };
const owner = () => readTokens().superadmin;

async function api<T = Record<string, unknown>>(path: string, init: RequestInit & { token?: string } = {}): Promise<{ status: number; body: T }> {
  const { token, ...rest } = init;
  const res = await fetch(`${VIDEOS_API_URL}${path}`, {
    ...rest,
    // Cloudflare's documented Turnstile test token, as support/api.ts createReport
    headers: { 'content-type': 'application/json', 'x-turnstile-token': 'XXXX.DUMMY.TOKEN.XXXX', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(rest.headers as Record<string, string>) },
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}
const comments = () => `/api/community/channels/${state.channelId}/posts/${state.postId}/comments`;
/** What someone who is not signed in reads. */
const publicText = async () => (await api<{ comments?: { id: string; content: string }[] }>(`${comments()}?limit=50&sortBy=newest`)).body.comments?.find((c) => c.id === state.commentId)?.content;
const post = (path: string, body: unknown, token = readTokens().moderator) => adminApi(path, { method: 'POST', token, body: JSON.stringify(body) });

async function shots(page: Page, name: string, path: string, ready: () => Promise<void>) {
  for (const locale of ['en', 'ar'] as const) {
    await setPreferences(page, { locale, theme: 'dark' });
    for (const [size, viewport] of [['desktop', { width: 1440, height: 1000 }], ['phone', { width: 390, height: 844 }]] as const) {
      await page.setViewportSize(viewport);
      await page.goto(path);
      await ready();
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}-${size}-${locale}.png`), animations: 'disabled' });
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await setPreferences(page, { locale: 'en', theme: 'dark' });
}

test.describe.configure({ mode: 'serial' });

test.describe('a hidden comment on a post', () => {
  test.beforeAll(async ({ browser }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'One browser: the server side is the same for all');
    test.skip(!LOCAL_STACK || !RUN_ID, 'The local stack only: it writes an AI check of the comment');
    test.setTimeout(180_000);
    const create = () => api<{ result?: { channel?: { id?: string } } }>('/api/channels', { method: 'POST', token: owner(), body: JSON.stringify({ name: `E2E restore ${RUN_TAG}`, description: '[e2e-admin] restore a comment', isMain: false }) });
    let channel = await create();
    if (channel.status === 404) {
      await createVideosProfile(owner(), accounts.superadmin.email, 'E2E super admin');
      channel = await create();
    }
    state.channelId = String(channel.body.result?.channel?.id ?? '');
    expect(state.channelId, `channel create -> ${channel.status}`).toBeTruthy();
    const made = await api<{ post?: { id?: string }; result?: { post?: { id?: string } } }>(`/api/community/channels/${state.channelId}/posts`, { method: 'POST', token: owner(), headers: { channelId: state.channelId }, body: JSON.stringify({ type: 'text', content: `E2E restore post ${RUN_TAG}`, visibility: 'public', commentsEnabled: true }) });
    state.postId = String(made.body.post?.id ?? made.body.result?.post?.id ?? '');
    expect(state.postId, `post create -> ${made.status}`).toBeTruthy();
    const commenter = await getAccessToken((await createRunUser(browser, 'restore', 'E2E commenter')).account);
    const comment = await api<{ comment?: { id?: string } }>(comments(), { method: 'POST', token: commenter, body: JSON.stringify({ content: TEXT }) });
    state.commentId = String(comment.body.comment?.id ?? '');
    expect(state.commentId, `comment create -> ${comment.status}`).toBeTruthy();
    await expect.poll(publicText, { timeout: 30_000 }).toBe(TEXT);
    await stackSql(REPORTS_DB, `INSERT INTO moderation_signals (id, subject_type, subject_id, parent_id, surface, channel_id, language, top_category, top_score, decision, priority, review_status, created_at) VALUES ('${SIGNAL}', 'post_comment', '${state.commentId}', '${state.postId}', 'post_comment', '${state.channelId}', 'en', 'spam', 0.91, 'flag', 60, 'pending', '${new Date().toISOString()}')`);
  });

  test.afterAll(async () => {
    if (!state.channelId) return;
    if (state.postId) await api(`/api/community/channels/${state.channelId}/posts/${state.postId}`, { method: 'DELETE', token: owner(), headers: { channelId: state.channelId } });
    await adminApi(`/api/content/channels/${encodeURIComponent(state.channelId)}`, { method: 'DELETE', token: owner() });
    await stackSql(REPORTS_DB, `DELETE FROM moderation_signals WHERE id = '${SIGNAL}'`);
    if (state.commentId) {
      await stackSql(REPORTS_DB, `DELETE FROM moderation_actions WHERE subject_id = '${state.commentId}'`);
      await stackSql(REPORTS_DB, `DELETE FROM site_settings_log WHERE key = 'content:comment:${state.commentId}'`);
    }
  });

  test('RPC-01 hidden from its report, then shown again from the same page', async ({ page, makeReport }) => {
    test.setTimeout(180_000);
    const report = await makeReport({ entityType: 'comment', entityId: state.commentId });
    // The comment's place reaches the lookup with the comments index
    await expect.poll(async () => ((await adminApi(`/api/moderation/reports/${report.id}`)).body.result as { item?: { found?: boolean } } | undefined)?.item?.found, { timeout: 60_000 }).toBe(true);
    await page.goto(`/moderation/reports/${report.id}`);
    await expect(page.getByTestId('report-item-text')).toHaveText(TEXT);
    await expect(page.getByTestId('report-restore')).toHaveCount(0);
    expect((await post(`/api/moderation/reports/${report.id}/action`, { action: 'removed', notes: 'looked like spam' })).status).toBe(200);
    await expect.poll(publicText, { timeout: 30_000 }).toBeUndefined();

    const button = page.getByTestId('report-restore-button');
    await shots(page, 'report-hidden-comment', `/moderation/reports/${report.id}`, async () => {
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport();
    });
    await page.goto(`/moderation/reports/${report.id}`);
    await waitForHydration(button);
    await expect(page.getByTestId('report-details').getByText('Hidden', { exact: true })).toBeVisible();
    await button.click();
    await expect(page.getByTestId('content-action-message')).toBeVisible();
    // The page says so itself, with no reload
    await expect(page.getByTestId('report-details').getByText('Hidden', { exact: true })).toHaveCount(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'report-shown-again-desktop-en.png'), animations: 'disabled' });
    await expect.poll(publicText, { timeout: 30_000 }).toBe(TEXT);
    await page.reload();
    await expect(page.getByTestId('report-details')).toBeVisible();
    await expect(page.getByTestId('report-restore')).toHaveCount(0);

    const log = await stackSql<{ new_value: string }>(REPORTS_DB, `SELECT new_value FROM site_settings_log WHERE key = 'content:comment:${state.commentId}' ORDER BY created_at, rowid`);
    expect(log.map((r) => (JSON.parse(r.new_value) as { action: string }).action)).toEqual(['hide', 'restore']);
  });

  test('RPC-02 the AI moderation page hides and shows it too', async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto(`/moderation/ai/${SIGNAL}`);
    await waitForHydration(page.getByTestId('ai-hide'));
    await page.getByTestId('ai-hide').click();
    await expect(page.getByTestId('ai-restore')).toBeVisible();
    await expect.poll(publicText, { timeout: 30_000 }).toBeUndefined();
    await shots(page, 'ai-hidden-comment', `/moderation/ai/${SIGNAL}`, async () => {
      await page.getByTestId('ai-restore').scrollIntoViewIfNeeded();
      await expect(page.getByTestId('ai-restore')).toBeInViewport();
    });
    await page.goto(`/moderation/ai/${SIGNAL}`);
    await waitForHydration(page.getByTestId('ai-restore'));
    await page.getByTestId('ai-restore').click();
    await expect(page.getByTestId('ai-hide')).toBeVisible();
    await expect.poll(publicText, { timeout: 30_000 }).toBe(TEXT);
  });
});
