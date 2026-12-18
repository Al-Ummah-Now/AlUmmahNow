import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { ns, onLocalStack, test } from './builders';
import { target } from './targets';
import { apiFetch } from './web-session';

const CONTROL = process.env.LOCAL_STACK_CONTROL_URL || 'http://127.0.0.1:3190';
const SWITCH_LANDS = { timeout: 60_000, intervals: [1_000, 2_000, 5_000] };
const idSql = (id: string) => "'" + id.replaceAll("'", "''") + "'";

async function sql(statement: string) {
  const response = await fetch(CONTROL + '/__stack/d1/al-ummah-now-search', { method: 'POST', body: statement });
  expect(response.ok, await response.text()).toBe(true);
}

async function capture(page: Page, directory: string | undefined, name: string) {
  if (!directory) return;
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveClass(new RegExp('(?:^| )' + colorScheme + '(?: |$)'));
    await page.screenshot({ path: join(directory, name + '-' + colorScheme + '.png'), fullPage: true, animations: 'disabled' });
  }
  await page.emulateMedia({ colorScheme: 'dark' });
}

async function setSwitch(enabled: boolean) {
  const now = new Date().toISOString();
  await sql(`
    INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at)
    VALUES ('duplicates', ${Number(enabled)}, 1, 'e2e-duplicates', '${now}')
    ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled,
      version = feature_switches.version + 1, updated_by = excluded.updated_by, updated_at = excluded.updated_at
  `);
}

test.use({ trace: 'off', video: 'off' });

test.describe('Duplicate management on the local stack', () => {
  test.skip(!onLocalStack(), 'Uses the loopback stack to seed historical video and playlist records');

  test('switch visibility, compare exact matches, soft-remove and restore', async ({ browser, ownData }) => {
    test.setTimeout(240_000);
    const creator = await ownData.createCreator(browser, 'duplicates-' + ns());
    const channel = creator.channelIds[0];
    const videoTitles = [{ en: 'Sunrise reflection', ar: 'تأمل عند الشروق' }, { en: 'Evening reflection', ar: 'تأمل عند المساء' }];
    // Ready first: the stack's own processing rewrites each record when it finishes, and if that
    // lands after the scan the group's revision changes under the review (409 stale_revision).
    const videos = await Promise.all(videoTitles.map((title) => ownData.createVideo(creator.user, channel, { title: title.en })));
    const channelPlaylist = await ownData.createPlaylist(creator.user, channel, { videoIds: [videos[0].id], isPublic: false });
    const personalPlaylist = await ownData.createPlaylist(creator.user, '', { videoIds: [videos[0].id], isPublic: false });
    const playlists = [channelPlaylist, personalPlaylist];
    const ids = videos.map(({ id }) => idSql(id)).join(',');
    const studio = (locale: string) => `${target().web}/${locale}/studio/${channel}/content/duplicates`;
    const url = (id: string) => CONTROL + '/__stack/r2/videos/' + encodeURIComponent(id);
    try {
      await setSwitch(false);
      for (const locale of ['en', 'ar']) {
        // A retry finds the switch the first attempt turned on: wait for "off" to land like "on" does below
        await expect.poll(async () => (await apiFetch(creator.user, '/api/v1/duplicates/groups?channelId=' + channel, { headers: { 'X-App-Locale': locale } })).status, SWITCH_LANDS).toBe(404);
        const response = await apiFetch(creator.user, '/api/v1/duplicates/groups?channelId=' + channel, { headers: { 'X-App-Locale': locale } });
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ code: 'feature_off', feature: 'duplicates', lang: locale });
      }
      const off = await browser.newContext({ storageState: creator.state });
      try {
        const page = await off.newPage();
        for (const locale of ['en', 'ar']) expect((await page.goto(studio(locale)))?.status()).toBe(404);
      } finally {
        await off.close();
      }

      const origin = crypto.randomUUID().replaceAll('-', '').slice(0, 11);
      for (const [index, video] of videos.entries()) {
        const previous = await fetch(url(video.id));
        expect(previous.ok).toBe(true);
        const record = await previous.json();
        const seeded = await fetch(url(video.id), {
          method: 'PUT', body: JSON.stringify({
            ...record, uploadStatus: 'ready', isDraft: false, duration: 30,
            title: videoTitles[index].en, titleLocalized: videoTitles[index],
            importedFrom: { platform: 'youtube', videoId: origin, madeForKids: false, publishedAt: null, importId: 'e2e' },
          }),
        });
        expect(seeded.ok, await seeded.text()).toBe(true);
      }
      await setSwitch(true);
      await expect.poll(async () => {
        const response = await apiFetch(creator.user, '/api/v1/duplicates/groups?channelId=' + channel);
        return response.status;
      }, SWITCH_LANDS).toBe(200);
      const scan = await apiFetch(creator.user, '/api/v1/duplicates/scans', {
        method: 'POST', body: JSON.stringify({ channelId: channel }),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      });
      expect(scan.status, await scan.clone().text()).toBe(202);
      const { data: scanJob } = await scan.json();
      await expect.poll(async () => {
        const result = await apiFetch(creator.user, '/api/v1/duplicates/jobs/' + scanJob.id);
        return (await result.json()).data?.status;
      }, SWITCH_LANDS).toBe('succeeded');

      const shots = process.env.DUPLICATES_REVIEW_SHOTS;
      if (shots) await mkdir(shots, { recursive: true });
      for (const locale of ['en', 'ar'] as const) {
        for (const layout of ['desktop', 'phone'] as const) {
          const context = await browser.newContext({
            storageState: creator.state, colorScheme: 'dark', reducedMotion: 'reduce',
            viewport: layout === 'phone' ? { width: 390, height: 844 } : { width: 1440, height: 960 },
          });
          try {
            await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web }]);
            const page = await context.newPage();
            const compare = locale === 'ar' ? 'مقارنة المرئيات' : 'Compare videos';
            const trash = locale === 'ar' ? 'سلة المحذوفات' : 'Trash';
            expect((await page.goto(studio(locale)))?.status()).toBe(200);
            const activeTab = page.getByTestId('studio-tab-duplicates');
            await expect(activeTab).toBeVisible();
            await expect(activeTab).toHaveAttribute('aria-current', 'page');
            await expect(activeTab).toHaveText(locale === 'ar' ? 'المرئيات المكرّرة' : 'Duplicates');
            const panel = page.getByTestId('studio-duplicates');
            await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
            await expect(panel.getByTestId('duplicate-confidence').first()).toHaveText(locale === 'ar' ? 'مطابق' : 'Exact');
            await capture(page, shots, `studio-groups-${locale}-${layout}`);
            await panel.getByRole('button', { name: compare }).first().click();
            await expect(panel.getByRole('checkbox')).toBeVisible();
            if (layout === 'phone') await expect(panel.getByTestId('studio-duplicate-actions')).toBeInViewport();
            await expect(panel.getByRole('heading', { name: videoTitles[1][locale] })).toBeVisible();
            await capture(page, shots, `studio-compare-${locale}-${layout}`);
            await panel.getByRole('checkbox').check();
            await panel.getByRole('button', { name: locale === 'ar' ? 'انقل إلى سلة المحذوفات' : 'Move to trash' }).click();
            await page.getByRole('alertdialog').getByRole('button', { name: locale === 'ar' ? 'انقل إلى سلة المحذوفات' : 'Move to trash' }).click();
            await expect(panel.getByText(locale === 'ar' ? 'طُبّقت التغييرات' : 'Changes applied')).toBeVisible({ timeout: 60_000 });
            await panel.getByRole('button', { name: trash }).click();
            const restore = panel.getByRole('button', { name: locale === 'ar' ? 'استعادة' : 'Restore' });
            await expect(restore).toBeVisible();
            await capture(page, shots, `studio-trash-${locale}-${layout}`);
            await restore.click();
            await expect(panel.getByText(locale === 'ar' ? 'لا توجد مرئيات مكرّرة في سلة المحذوفات' : 'No duplicate videos in trash')).toBeVisible({ timeout: 60_000 });
            for (const [kind, id] of [['studio', channelPlaylist], ['library', personalPlaylist]] as const) {
              const playlistUrl = CONTROL + '/__stack/r2/playlists/' + encodeURIComponent(id);
              const original = await fetch(playlistUrl).then((response) => response.json());
              const seeded = await fetch(playlistUrl, {
                method: 'PUT', body: JSON.stringify({
                  ...original, videos: [videos[0].id, videos[0].id],
                  titleLocalized: { en: 'Daily reflections', ar: 'تأملات يومية' },
                  descriptionLocalized: { en: 'A collection of reflections', ar: 'مجموعة من التأملات' },
                }),
              });
              expect(seeded.ok, await seeded.text()).toBe(true);
              const path = kind === 'studio' ? `/studio/${channel}/playlists/${id}` : `/playlist/${id}`;
              await page.goto(`${target().web}/${locale}${path}`);
              await page.getByTestId('playlist-find-duplicates').click();
              const cleanup = page.getByRole('dialog').filter({ has: page.getByRole('heading', {
                name: locale === 'ar' ? 'العناصر المكرّرة في القائمة' : 'Repeated playlist entries',
              }) });
              const entryTitle = videoTitles[0][locale];
              await expect(cleanup.getByRole('radio', { name: new RegExp(entryTitle) })).toHaveCount(2);
              await capture(page, shots, `${kind}-playlist-${locale}-${layout}`);
              await cleanup.getByRole('button', { name: locale === 'ar' ? 'إزالة التكرارات' : 'Remove duplicates' }).click();
              await page.getByRole('alertdialog').getByRole('button', { name: locale === 'ar' ? 'إزالة التكرارات' : 'Remove duplicates' }).click();
              await expect.poll(async () => {
                const saved = await fetch(playlistUrl).then((response) => response.json());
                return saved.videos;
              }, SWITCH_LANDS).toEqual([videos[0].id]);
            }
            const rescan = await apiFetch(creator.user, '/api/v1/duplicates/scans', {
              method: 'POST', body: JSON.stringify({ channelId: channel }),
              headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
            });
            expect(rescan.status).toBe(202);
            const { data } = await rescan.json();
            await expect.poll(async () => {
              const result = await apiFetch(creator.user, '/api/v1/duplicates/jobs/' + data.id);
              return (await result.json()).data?.status;
            }, SWITCH_LANDS).toBe('succeeded');
          } finally {
            await context.close();
          }
        }
      }
    } finally {
      await sql(`
        DELETE FROM duplicate_groups WHERE channel_id = ${idSql(channel)}
          OR id IN (SELECT group_id FROM duplicate_group_members WHERE video_id IN (${ids}));
        DELETE FROM duplicate_group_members WHERE video_id IN (${ids});
        DELETE FROM duplicate_evidence WHERE video_id IN (${ids});
        DELETE FROM duplicate_removals WHERE video_id IN (${ids});
        DELETE FROM duplicate_playlist_journal WHERE video_id IN (${ids});
        DELETE FROM duplicate_metadata_journal WHERE video_id IN (${ids});
        DELETE FROM admin_jobs WHERE kind = 'duplicates.playlist-remove' AND target_id IN (${playlists.map(idSql).join(',')});
        DELETE FROM duplicate_scan_state WHERE channel_id = ${idSql(channel)};
        DELETE FROM feature_switches WHERE key = 'duplicates' AND updated_by = 'e2e-duplicates';
      `);
    }
  });
});
