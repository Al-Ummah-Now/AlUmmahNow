/**
 * All comments need channel approval (Comments → Settings), end to end: an admin turns it on on the page, a new
 * comment on a community post and on a video waits for the channel and nobody else sees it, the channel approves it
 * in the list it already uses, and after the switch goes off new comments are public at once while the video's own
 * setting never changed.
 *
 * The switch is site-wide: the shared-state project (run alone, after the parallel projects), and it is put back
 * and its record removed however the run ends. COMMENT_APPROVAL_REVIEW_SHOTS=<dir> also writes review pictures.
 */
import { join } from 'node:path';
import { test, expect } from './support/fixtures';
import { adminApi, readTokens } from './support/api';
import { LOCAL_STACK, RUN_ID, RUN_TAG, SHARED_STATE_PROJECT, VIDEOS_API_URL, accounts } from './support/env';
import { stackR2, stackSql } from './support/local-stack';
import { getAccessToken } from './support/oauth';
import { createRunUser, createVideosProfile } from './support/profiles';
import { horizontalOverflow, setPreferences, waitForHydration } from './support/ui';

const SHOTS = process.env.COMMENT_APPROVAL_REVIEW_SHOTS;
const SETTING = '/api/platform-limits/comment-approval';
/** Each server reads the switch again after 30 s */
const SWITCH_LANDS = { timeout: 60_000, intervals: [2_000, 5_000] };
const owner = () => readTokens().superadmin;

const state = { channelId: '', postId: '', videoId: '', commenter: '' };

async function api<T = Record<string, unknown>>(path: string, init: RequestInit & { token?: string } = {}): Promise<{ status: number; body: T }> {
  const { token, ...rest } = init;
  const res = await fetch(`${VIDEOS_API_URL}${path}`, {
    ...rest,
    // Cloudflare's documented Turnstile test token, as support/api.ts createReport
    headers: { 'content-type': 'application/json', 'x-turnstile-token': 'XXXX.DUMMY.TOKEN.XXXX', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(rest.headers as Record<string, string>) },
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}
const policy = async () => (await api<{ result?: { approvalRequired?: boolean } }>(`/api/comments/policy?at=${Date.now()}`)).body.result?.approvalRequired;
const postComments = () => `/api/community/channels/${state.channelId}/posts/${state.postId}/comments`;
type PostList = { comments?: { id: string; content: string; isHeld?: boolean }[] };
const seenOnPost = async (token?: string) => (await api<PostList>(`${postComments()}?limit=50&sortBy=newest`, { token })).body.comments ?? [];
const videoSetting = async (token: string) => {
  const { status, body } = await api<{ commentSettings?: string; result?: { commentSettings?: string } }>(`/api/videos/${state.videoId}`, { token });
  expect(status, 'the video').toBe(200);
  return body.result?.commentSettings ?? body.commentSettings ?? 'on';
};

test.describe.configure({ mode: 'serial' });

test.describe('all comments need channel approval', () => {
  test.beforeAll(async ({ browser }, testInfo) => {
    test.skip(testInfo.project.name !== SHARED_STATE_PROJECT, 'The shared-state project only: the switch is site-wide');
    test.skip(!LOCAL_STACK || !RUN_ID, 'The local stack only: the switch holds every channel\'s comments');
    test.setTimeout(180_000);
    // The pictures show who changed it by name
    if (SHOTS) await createVideosProfile(readTokens().admin, accounts.admin.email, 'E2E admin');
    const create = () => api<{ result?: { channel?: { id?: string } } }>('/api/channels', { method: 'POST', token: owner(), body: JSON.stringify({ name: `E2E approval ${RUN_TAG}`, description: '[e2e-admin] comment approval', isMain: false }) });
    let channel = await create();
    if (channel.status === 404) {
      await createVideosProfile(owner(), accounts.superadmin.email, 'E2E super admin');
      channel = await create();
    }
    state.channelId = String(channel.body.result?.channel?.id ?? '');
    expect(state.channelId, `channel create -> ${channel.status}`).toBeTruthy();
    const headers = { channelId: state.channelId };
    const post = await api<{ post?: { id?: string }; result?: { post?: { id?: string } } }>(`/api/community/channels/${state.channelId}/posts`, { method: 'POST', token: owner(), headers, body: JSON.stringify({ type: 'text', content: `E2E approval post ${RUN_TAG}`, visibility: 'public', commentsEnabled: true }) });
    state.postId = String(post.body.post?.id ?? post.body.result?.post?.id ?? '');
    expect(state.postId, `post create -> ${post.status}`).toBeTruthy();
    const video = await api<{ result?: { videoId?: string } }>('/api/videos/upload/initiate', { method: 'POST', token: owner(), headers, body: JSON.stringify({ title: `E2E approval video ${RUN_TAG}`, description: '[e2e-admin] comment approval', isPublic: true, fileSize: 1024, mimeType: 'video/mp4' }) });
    state.videoId = String(video.body.result?.videoId ?? '');
    expect(state.videoId, `upload initiate -> ${video.status}`).toBeTruthy();
    // Watchable without a file: this spec is about its comments
    const record = (await (await stackR2('GET', 'videos', state.videoId)).json()) as Record<string, unknown>;
    expect((await stackR2('PUT', 'videos', state.videoId, { ...record, uploadStatus: 'ready' })).ok).toBe(true);
    state.commenter = await getAccessToken((await createRunUser(browser, 'commenter', 'E2E commenter')).account);
  });

  test.afterAll(async () => {
    if (!state.channelId) return;
    await adminApi(SETTING, { method: 'PUT', body: JSON.stringify({ required: false }) });
    const headers = { channelId: state.channelId };
    if (state.postId) await api(`/api/community/channels/${state.channelId}/posts/${state.postId}`, { method: 'DELETE', token: owner(), headers });
    if (state.videoId) await api(`/api/videos/${state.videoId}`, { method: 'DELETE', token: owner(), headers });
    await adminApi(`/api/content/channels/${encodeURIComponent(state.channelId)}`, { method: 'DELETE', token: owner() });
    await stackR2('DELETE', 'global-settings', 'ops/comment-approval.json');
    await stackSql('al-ummah-now-reports', `DELETE FROM site_settings_log WHERE key = 'platform:comment-approval'`);
  });

  test('CAP-01 an admin turns it on on the page, with the change recorded; a moderator may not', async ({ page }) => {
    test.setTimeout(150_000);
    expect((await adminApi(SETTING, { method: 'PUT', token: readTokens().moderator, body: JSON.stringify({ required: true }) })).status).toBe(403);
    await page.goto('/comments/settings');
    const box = page.getByTestId('comment-approval-required');
    await waitForHydration(box);
    await expect(box).not.toBeChecked();
    await box.check();
    await page.getByTestId('page-save').click();
    await expect(page.getByTestId('comment-approval-setting')).toHaveAttribute('data-required', 'true');
    await page.reload();
    await expect(page.getByTestId('comment-approval-required')).toBeChecked();
    await expect(page.getByTestId('comment-approval-last-changed')).toBeVisible();
    await expect(page.getByTestId('comment-approval-history').getByRole('listitem')).toHaveCount(1);
    await expect.poll(policy, SWITCH_LANDS).toBe(true);
  });

  for (const locale of ['en', 'ar'] as const) {
    test(`CAP-02 ${locale}: the page fits a desktop and a phone`, async ({ page }) => {
      await setPreferences(page, { locale, theme: 'dark' });
      for (const [size, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
        await page.setViewportSize(viewport);
        await page.goto('/comments/settings');
        await expect(page.getByTestId('comment-approval-setting')).toBeVisible();
        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
        if (!SHOTS) continue;
        await expect(page.getByTestId('comment-approval-last-changed').getByRole('link')).toBeVisible();
        await page.screenshot({ path: join(SHOTS, `admin-comments-settings-${size}-${locale}.png`), animations: 'disabled' });
        if (size === 'desktop') continue;
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await page.screenshot({ path: join(SHOTS, `admin-comments-settings-${size}-end-${locale}.png`), animations: 'disabled' });
      }
    });
  }

  test('CAP-03 a comment on a post waits: its writer sees it, nobody else does, until the channel approves it', async () => {
    test.setTimeout(150_000);
    // Markup characters come back as they were typed
    const text = `E2E approval waits & <ok> ${RUN_TAG}`;
    // The switch reaches the server within 30 s; a comment sent before that is public
    await expect.poll(async () => {
      const made = await api<{ comment?: { isHeld?: boolean } }>(postComments(), { method: 'POST', token: state.commenter, body: JSON.stringify({ content: text }) });
      expect(made.status).toBe(201);
      return made.body.comment?.isHeld === true;
    }, SWITCH_LANDS).toBe(true);
    const mine = (await seenOnPost(state.commenter)).find((c) => c.content === text && c.isHeld);
    expect(mine, 'the writer sees it as waiting').toBeTruthy();
    expect((await seenOnPost()).some((c) => c.id === mine!.id), 'a visitor sees it').toBe(false);

    const headers = { channelId: state.channelId };
    await expect.poll(async () => {
      const held = await api<{ items?: { id: string }[] }>(`/api/channels/${state.channelId}/comments?tab=held`, { token: owner(), headers });
      return (held.body.items ?? []).some((c) => c.id === mine!.id);
    }, { timeout: 60_000 }).toBe(true);
    const approved = await api<{ results?: { ok: boolean }[] }>(`/api/channels/${state.channelId}/comments/bulk`, { method: 'POST', token: owner(), headers, body: JSON.stringify({ action: 'approve', items: [{ kind: 'post', targetId: state.postId, commentId: mine!.id }] }) });
    expect(approved.body.results?.[0]?.ok, JSON.stringify(approved.body)).toBe(true);
    await expect.poll(async () => (await seenOnPost()).some((c) => c.id === mine!.id), { timeout: 30_000 }).toBe(true);

    // Its writer changes it: visitors keep the approved text until the channel approves the new one
    const changed = `${text}, changed`;
    const textFor = async (token?: string) => (await seenOnPost(token)).find((c) => c.id === mine!.id)?.content;
    const edit = await api<{ comment?: { content?: string; isEditHeld?: boolean } }>(`${postComments()}/${mine!.id}`, { method: 'PUT', token: state.commenter, body: JSON.stringify({ content: changed }) });
    expect([edit.status, edit.body.comment?.content, edit.body.comment?.isEditHeld]).toEqual([200, changed, true]);
    expect([await textFor(), await textFor(state.commenter)]).toEqual([text, changed]);
    const bulk = (action: string, textVersion?: string) => api<{ results?: { ok: boolean; error?: string; current?: { text: string; textVersion: string } }[] }>(`/api/channels/${state.channelId}/comments/bulk`, { method: 'POST', token: owner(), headers, body: JSON.stringify({ action, items: [{ kind: 'post', targetId: state.postId, commentId: mine!.id, textVersion }] }) });
    const waiting = await api<{ items?: { id: string; text: string; publicText?: string; textVersion?: string }[] }>(`/api/channels/${state.channelId}/comments?tab=held`, { token: owner(), headers });
    expect(waiting.body.items?.find((c) => c.id === mine!.id)).toMatchObject({ text: changed, publicText: text });

    // Changed again after the channel read it: nothing is published until the channel approves that text
    const read = waiting.body.items!.find((c) => c.id === mine!.id)!.textVersion;
    const swapped = `${text}, swapped`;
    expect((await api(`${postComments()}/${mine!.id}`, { method: 'PUT', token: state.commenter, body: JSON.stringify({ content: swapped }) })).status).toBe(200);
    const refused = (await bulk('approve', read)).body.results?.[0];
    expect([refused?.ok, refused?.error, refused?.current?.text]).toEqual([false, 'text_changed', swapped]);
    expect(await textFor()).toBe(text);
    expect((await bulk('approve', refused!.current!.textVersion)).body.results?.[0]?.ok).toBe(true);
    expect(await textFor()).toBe(swapped);
  });

  test('CAP-04 a video tells viewers "held" and its channel its own setting; off again, both are as before', async () => {
    test.setTimeout(150_000);
    await expect.poll(() => videoSetting(state.commenter), SWITCH_LANDS).toBe('held');
    expect(await videoSetting(owner())).toBe('on');
    expect((await adminApi(SETTING, { method: 'PUT', body: JSON.stringify({ required: false }) })).status).toBe(200);
    await expect.poll(() => videoSetting(state.commenter), SWITCH_LANDS).toBe('on');
    expect(await videoSetting(owner())).toBe('on');
    const made = await api<{ comment?: { id?: string; isHeld?: boolean } }>(postComments(), { method: 'POST', token: state.commenter, body: JSON.stringify({ content: `E2E approval off ${RUN_TAG}` }) });
    expect(made.body.comment?.isHeld ?? false).toBe(false);
    expect((await seenOnPost()).some((c) => c.id === made.body.comment?.id)).toBe(true);
  });
});
