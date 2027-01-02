/**
 * Videos for kids are checked before the kids category shows them (owner 2026-12-23), on the local stack:
 * - a creator's public videos in the kids category stay out of it until they are found suitable, and stay on their
 *   channel and watch page meanwhile;
 * - none of them has captions, so each check first gets its own transcript from a caption job, and the admin sees that it
 *   waits for one; the creator sees neither the job nor what it wrote;
 * - one the check clears appears; one it refuses does not, and Studio says why (en + ar) and lets the creator ask for
 *   another look; one it cannot be sure about (nothing is said in it) waits for a person;
 * - a person confirms that one in the admin's Kids check, and it appears; an edit takes it out again;
 * - the creator's own token cannot reach the staff's decision.
 * The model is not called: the processor answers "[e2e-kids:<name>]" in a title from its test hook. Its own channel and
 * videos, deleted afterwards; the kids category itself is only read.
 */
import { readFileSync } from 'fs';
import * as path from 'path';
import { expect, type Page } from '@playwright/test';
import { workerAdminPage } from './admin-session';
import { ns, onLocalStack, test } from './builders';
import { CONTROL } from './media-providers';
import { target } from './targets';
import { apiFetch, type WebUser } from './web-session';

const KIDS = 'islamic_kids';
const THUMBNAIL = readFileSync(path.join(__dirname, '..', 'test-fixtures', 'e2e-thumbnail.jpg'));
/** The review's sound of the 40 second clip. The stack's speech-to-text hears nine seconds in each, so nearly all of it */
const SPOKEN = [[4_000, 20_000], [20_000, 40_000]] as const;
// Queue batching, the job, then the lists' short edge cache
const LANDS = { timeout: 120_000, intervals: [1_000, 2_000, 5_000] };

const REVIEW_MEDIA = `${CONTROL}/__stack/r2/al-ummah-now-media-private`;
/** The product deletes review files by their age, not with the video, so this spec deletes its own */
const reviewFiles: string[] = [];
const store = async (key: string, body: BodyInit) => {
  reviewFiles.push(key);
  expect((await fetch(`${REVIEW_MEDIA}/${key}`, { method: 'PUT', body })).ok, key).toBe(true);
};
/** The state of a video's caption job */
const captionJob = async (videoId: string) => {
  const res = await fetch(`${CONTROL}/__stack/d1/al-ummah-now-search`, { method: 'POST', body: `SELECT status FROM caption_jobs WHERE video_id = '${videoId}'` });
  return JSON.stringify(await res.json()).match(/"status":"(\w+)"/g)?.join() ?? 'none';
};

test.use({ trace: 'off', video: 'off' });

test.describe('Kids category check', () => {
  test.skip(!onLocalStack(), 'Uses the loopback stack: its answers come from the test hook');
  test.afterEach(async () => {
    for (const key of reviewFiles.splice(0)) await fetch(`${REVIEW_MEDIA}/${key}`, { method: 'DELETE' });
  });

  test('hidden from the kids category until found suitable; Studio says why; a person decides', async ({ browser, ownData }) => {
    test.setTimeout(420_000);
    const creator = await ownData.createCreator(browser, `kids-${ns()}`);
    const channel = creator.channelIds[0]!;
    const stamp = Date.now().toString(36);
    const send = async (path: string, form: FormData) => {
      const res = await apiFetch(creator.user, path, { method: 'POST', headers: { channelId: channel }, body: form });
      expect(res.status, `${path}: ${await res.text()}`).toBeLessThan(300);
    };
    // Stills, and for a `whole` one also what is said and its own thumbnail (the check reads pictures from the platform's hosts
    // only). As the review stores them: the stack has no media worker, and the check fetches no picture from the stack's made-up video host
    const make = async (name: string, hook: string, whole: boolean) => {
      const video = await ownData.createVideo(creator.user, channel, { clip: 'landscape40', title: `${name} ${ns()} ${stamp} [e2e-kids:${hook}]` });
      if (whole) {
        const picture = new FormData();
        picture.append('file', new Blob([THUMBNAIL], { type: 'image/jpeg' }), 'thumbnail.jpg');
        await send(`/api/videos/${video.id}/thumbnail`, picture);
      }
      const review = `review/${video.id}/e2e`;
      const frames = [5_000, 20_000, 35_000].map((atMs, i) => ({ key: `${review}/frames/${i}.jpg`, atMs, sceneCut: false }));
      const audio = (whole ? SPOKEN : []).map(([startMs, endMs], i) => ({ key: `${review}/audio/${i}.mp3`, startMs, endMs }));
      for (const frame of frames) await store(frame.key, new Uint8Array(THUMBNAIL));
      for (const chunk of audio) await store(chunk.key, 'sound');
      const createdAt = new Date().toISOString();
      await store(`${review}/manifest.json`, JSON.stringify({ videoId: video.id, rev: 'e2e', durationMs: 40_000, frames, audio, capped: false, createdAt }));
      const record = `${CONTROL}/__stack/r2/videos/${encodeURIComponent(video.id)}`;
      const stored = (await (await fetch(record)).json()) as object;
      // The clip's own length: the stack's video host says 90 seconds of every clip
      expect((await fetch(record, { method: 'PUT', body: JSON.stringify({ ...stored, duration: 40, review: { status: 'approved', reviewId: 'e2e', timing: 'pre', since: createdAt, manifestKey: `${review}/manifest.json` } }) })).ok).toBe(true);
      return video;
    };
    // A transcript is written only next to a fresh copy of the Quran text. The stack has none: an empty one, with no text to match
    if (!(await fetch(`${REVIEW_MEDIA}/quran/current.json`)).ok) {
      const [version, syncedAt] = [`e2e-${stamp}`, new Date().toISOString()];
      await store(`quran/index/${version}.json`, JSON.stringify({ v: 1, version, syncedAt, words: '', locs: [] }));
      await store('quran/current.json', JSON.stringify({ v: 1, version, syncedAt, builtAt: syncedAt, surahs: 0, words: 0 }));
    }
    const clear = await make('Counting stars', 'clear', true);
    const refused = await make('The night battle', 'not_suitable', false);
    const unsure = await make('A quiet garden', 'clear', false);
    const edit = async (user: WebUser, id: string, body: Record<string, unknown>) => {
      const res = await apiFetch(user, `/api/videos/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', channelId: channel }, body: JSON.stringify(body) });
      expect(res.status, await res.text()).toBe(200);
    };
    for (const v of [clear, refused, unsure]) await edit(creator.user, v.id, { category: KIDS });

    const check = async (id: string) =>
      ((await (await apiFetch(creator.user, `/api/videos/${id}/kids-check`, { headers: { channelId: channel } })).json()) as { result?: { state: string } }).result?.state;
    const visitor = await browser.newContext();
    const staff = await (await workerAdminPage()).context().newPage();
    const studio = await browser.newContext({ storageState: creator.state });
    try {
      const page = await visitor.newPage();
      const row = (id: string) => staff.locator(`[data-testid="kids-row"][data-video-id="${id}"]`);

      // Each waits for its own transcript, and says so to the staff only
      await expect(async () => {
        await staff.goto(`${target().adminWeb}/moderation/review/kids?view=waiting&category=${KIDS}&limit=100`);
        for (const v of [clear, refused, unsure]) await expect(row(v.id).getByTestId('kids-state')).toContainText('Waiting for its transcript', { timeout: 2_000 });
      }).toPass(LANDS);
      for (const v of [clear, refused, unsure]) await expect.poll(() => captionJob(v.id), LANDS).toBe('"status":"ready"');
      expect(await check(clear.id)).toBe('checking');
      // It is for the check alone: no caption job, draft or track of the creator's
      const jobs = await apiFetch(creator.user, `/api/videos/${clear.id}/captions/jobs`, { headers: { channelId: channel } });
      expect(((await jobs.json()) as { data: { jobs: unknown[] } }).data.jobs).toEqual([]);
      const video = (await (await fetch(`${target().api}/api/videos/${clear.id}`)).json()) as { id?: string; subtitles?: unknown[] };
      expect(video.id).toBe(clear.id);
      expect(video.subtitles ?? []).toEqual([]);
      // Deployed, the minute's cron wakes the check (api-videos test/kids-transcripts.spec.ts). The stack runs no crons, and
      // running that one here would also probe the media providers other specs break on purpose
      for (const v of [clear, refused, unsure]) {
        await staff.goto(`${target().adminWeb}/moderation/review/kids/${v.id}`);
        await staff.getByTestId('kids-recheck').click();
        await expect(staff.getByTestId('kids-state').first()).not.toContainText('transcript');
      }
      await expect.poll(() => check(clear.id), LANDS).toBe('shown');
      await expect.poll(() => check(refused.id), LANDS).toBe('not_shown');
      // The check has ended: a person decides, so its creator is not told it is still being checked
      await expect.poll(() => check(unsure.id), LANDS).toBe('with_person');
      const card = (p: Page, id: string) => p.locator(`a[href*="/video/${id}"]`).first();
      const kidsPages = ['/en/search?type=video&category=', '/ar/search?type=video&category=', '/en?category='].map((path) => `${target().web}${path}${KIDS}`);

      // The cleared one is in every kids place, the other two in none
      for (const url of kidsPages) {
        await expect(async () => {
          await page.goto(url);
          await expect(card(page, clear.id)).toBeVisible({ timeout: 5_000 });
        }).toPass(LANDS);
        await expect(card(page, refused.id)).toHaveCount(0);
        await expect(card(page, unsure.id)).toHaveCount(0);
      }
      // Everywhere else they stay
      await page.goto(`${target().web}/en/channels/${channel}`);
      await expect(card(page, refused.id)).toBeVisible();
      expect((await fetch(`${target().api}/api/videos/${refused.id}`)).status).toBe(200);

      // Studio: why, and one way to ask
      const editor = await studio.newPage();
      await editor.goto(`${target().web}/en/studio/${channel}/content/videos/${refused.id}/edit`);
      const notice = editor.getByTestId('video-edit-kids-check');
      await expect(notice).toHaveAttribute('data-state', 'not_shown');
      await expect(notice).toContainText('Not shown in the kids category');
      await expect(notice.getByTestId('video-edit-kids-reason').first()).toBeVisible();
      await notice.getByTestId('video-edit-kids-ask').click();
      await expect(notice.getByTestId('video-edit-kids-asked')).toBeVisible();
      await expect(notice.getByTestId('video-edit-kids-ask')).toHaveCount(0);
      await editor.goto(`${target().web}/ar/studio/${channel}/content/videos/${unsure.id}/edit`);
      await expect(notice).toHaveAttribute('data-state', 'with_person');
      await expect(notice).toContainText('بانتظار أن يشاهده أحد المراجعين');

      // A creator is no reviewer
      const own = await fetch(`${target().adminApi}/api/review/kids/${unsure.id}/decision`, {
        method: 'POST', headers: { Authorization: `Bearer ${creator.user.accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ suitable: true, contentKey: 'x' }),
      });
      expect([401, 403]).toContain(own.status);

      // A person: both wait for one, the asked one says so
      await staff.goto(`${target().adminWeb}/moderation/review/kids?category=${KIDS}&limit=100`);
      await expect(row(refused.id).getByTestId('kids-row-asked')).toBeVisible();
      await expect(row(unsure.id)).toHaveAttribute('data-state', 'needs_person');
      await expect(row(clear.id)).toHaveCount(0);
      await row(unsure.id).getByTestId('kids-row-open').click();
      await expect(staff.getByTestId('kids-reasons').locator('[data-code="no_speech"]')).toBeVisible();
      await staff.getByTestId('kids-suitable').click();
      await expect.poll(() => check(unsure.id), LANDS).toBe('shown');
      await expect(async () => {
        await page.goto(kidsPages[0]!);
        await expect(card(page, unsure.id)).toBeVisible({ timeout: 5_000 });
      }).toPass(LANDS);

      // An edit is new content: out at once, and a person decides again (still nothing said in it)
      await edit(creator.user, unsure.id, { title: `Changed ${ns()} ${stamp} [e2e-kids:clear]` });
      await expect.poll(() => check(unsure.id), LANDS).toBe('with_person');
      await expect(async () => {
        await page.goto(kidsPages[0]!);
        await expect(card(page, clear.id)).toBeVisible({ timeout: 5_000 });
        await expect(card(page, unsure.id)).toHaveCount(0);
      }).toPass(LANDS);
    } finally {
      await studio.close();
      await staff.close();
      await visitor.close();
    }
  });
});
