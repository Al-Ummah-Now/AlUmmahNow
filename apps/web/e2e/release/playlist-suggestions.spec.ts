import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Browser, type BrowserContextOptions, type Locator, type Page } from '@playwright/test';
import { ns, onLocalStack, test } from './builders';
import { target } from './targets';
import { apiFetch } from './web-session';

/**
 * Suggested playlists (wiki AUN-PLAYLIST-SUGGEST): a creator's numbered series becomes a playlist
 * draft; Review, untick, create in order; the editor's picker suggests the next number; "Not now"
 * and "Show again"; the switch off answers feature_off. And an older channel (videos stored before the
 * feature, never searched, one season already a playlist, Arabic-only titles): the entry shows, the first
 * visit backfills, seasons and series parts are separate suggestions with Arabic names (owner 2026-12-15).
 * Own creator and videos, seeded through the stack's R2 control (no uploads), removed afterwards.
 */

const CONTROL = process.env.LOCAL_STACK_CONTROL_URL || 'http://127.0.0.1:3190';
const LANDS = { timeout: 60_000, intervals: [1_000, 2_000, 5_000] };
const idSql = (id: string) => "'" + id.replaceAll("'", "''") + "'";
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const arabic = (n: number) => String(n).replace(/\d/g, (d) => AR_DIGITS[Number(d)]);

async function sql(statement: string) {
  const response = await fetch(CONTROL + '/__stack/d1/al-ummah-now-search', { method: 'POST', body: statement });
  expect(response.ok, await response.text()).toBe(true);
}

async function setSwitch(enabled: boolean) {
  const now = new Date().toISOString();
  await sql(`
    INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at)
    VALUES ('playlistSuggestions', ${Number(enabled)}, 1, 'e2e-playlist-suggest', '${now}')
    ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled,
      version = feature_switches.version + 1, updated_by = excluded.updated_by, updated_at = excluded.updated_at
  `);
}

async function capture(page: Page, directory: string | undefined, name: string, focus?: Locator) {
  if (!directory) return;
  // A frame shows the page as it settles, never its loading skeletons (lists mark them aria-busy)
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 30_000 });
  // Centred, so a block already half on screen is shown whole in a viewport frame
  await focus?.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveClass(new RegExp('(?:^| )' + colorScheme + '(?: |$)'));
    await page.screenshot({ path: join(directory, name + '-' + colorScheme + '.png'), fullPage: true, animations: 'disabled' });
  }
  await page.emulateMedia({ colorScheme: 'dark' });
}

async function studioPage(browser: Browser, state: BrowserContextOptions['storageState'], layout: 'desktop' | 'phone') {
  const context = await browser.newContext({
    storageState: state, colorScheme: 'dark', reducedMotion: 'reduce',
    viewport: layout === 'phone' ? { width: 390, height: 844 } : { width: 1440, height: 960 },
  });
  await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web }]);
  return { context, page: await context.newPage() };
}

test.use({ trace: 'off', video: 'off' });

test.describe('Suggested playlists on the local stack', () => {
  test.skip(!onLocalStack(), 'Seeds ready videos through the loopback stack');
  // Both tests turn the site switch: one at a time
  test.describe.configure({ mode: 'serial' });

  test('series → draft → playlist in order; the picker suggests the next; Not now; switch off', async ({ browser, ownData }) => {
    test.setTimeout(300_000);
    const creator = await ownData.createCreator(browser, 'plsuggest-' + ns());
    const channel = creator.channelIds[0];
    const lessons = [1, 2, 3, 4].map((n) => ({ en: `Lesson ${n}: Purification`, ar: `الدرس ${arabic(n)}: الطهارة` }));
    const titles = [...lessons, { en: 'Friday reminder', ar: 'تذكير الجمعة' }];
    const videos: string[] = [];
    for (const title of titles) videos.push((await ownData.initiateVideo(creator.user, channel, { title: title.en, size: 1024, isPublic: true })).id);
    const ids = videos.map(idSql).join(',');
    const shots = process.env.PLAYLIST_SUGGEST_REVIEW_SHOTS;
    if (shots) await mkdir(shots, { recursive: true });
    const studio = (locale: string, path = '') => `${target().web}/${locale}/studio/${channel}/playlists${path}`;
    const playlists: string[] = [];
    ownData.onCleanup('suggested playlists of ' + channel, async () => {
      for (const id of playlists) await apiFetch(creator.user, `/api/playlists/${id}`, { method: 'DELETE', headers: { channelId: channel } });
    });

    try {
      // Ready, named in both languages, newest last (the stack's R2 control: no encode)
      for (const [index, id] of videos.entries()) {
        const url = CONTROL + '/__stack/r2/videos/' + encodeURIComponent(id);
        const record = await (await fetch(url)).json();
        const seeded = await fetch(url, {
          method: 'PUT', body: JSON.stringify({
            ...record, uploadStatus: 'ready', isDraft: false, duration: 600 + index,
            title: titles[index].en, titleLocalized: titles[index],
          }),
        });
        expect(seeded.ok, await seeded.text()).toBe(true);
      }

      // Off: the API answers feature_off in the caller's language, the page says so and offers nothing
      await setSwitch(false);
      for (const locale of ['en', 'ar']) {
        await expect.poll(async () => (await apiFetch(creator.user, '/api/v1/playlist-suggestions?channelId=' + channel, { headers: { 'X-App-Locale': locale } })).status, LANDS).toBe(404);
        const response = await apiFetch(creator.user, '/api/v1/playlist-suggestions?channelId=' + channel, { headers: { 'X-App-Locale': locale } });
        expect(await response.json()).toMatchObject({ code: 'feature_off', feature: 'playlistSuggestions', lang: locale });
      }
      {
        const { context, page } = await studioPage(browser, creator.state, 'desktop');
        try {
          await page.goto(studio('en', '/suggested'));
          await expect(page.getByTestId('suggested-playlists').getByRole('alert')).toBeVisible();
          await expect(page.getByTestId('suggestions-find')).toHaveCount(0);
          await page.goto(studio('en'));
          await expect(page.getByTestId('new-playlist-link')).toBeVisible();
          // Off is the one case with no entry (the feature list leaves it out)
          await expect(page.getByTestId('suggested-playlists-banner')).toHaveCount(0);
        } finally {
          await context.close();
        }
      }

      // On: a search finds the series (Lessons 1–4); the Friday reminder stays out of it
      await setSwitch(true);
      await expect.poll(async () => (await apiFetch(creator.user, '/api/v1/playlist-suggestions?channelId=' + channel)).status, LANDS).toBe(200);
      const scan = await apiFetch(creator.user, '/api/v1/playlist-suggestions/scans', {
        method: 'POST', body: JSON.stringify({ channelId: channel }),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      });
      expect(scan.status, await scan.clone().text()).toBe(202);
      const { data: job } = await scan.json();
      await expect.poll(async () => {
        const answer = await apiFetch(creator.user, `/api/v1/playlist-suggestions/jobs/${job.id}?channelId=${channel}`);
        return (await answer.json()).data?.status;
      }, LANDS).toBe('succeeded');
      const listed = await (await apiFetch(creator.user, '/api/v1/playlist-suggestions?channelId=' + channel)).json();
      expect(listed.data.items).toHaveLength(1);
      expect(listed.data.items[0]).toMatchObject({ kind: 'series', memberCount: 4, numbers: { first: 1, last: 4 } });

      // Every locale and layout: the banner on Playlists leads to the drafts; the review lists them in order
      for (const locale of ['en', 'ar'] as const) {
        for (const layout of ['desktop', 'phone'] as const) {
          const { context, page } = await studioPage(browser, creator.state, layout);
          try {
            expect((await page.goto(studio(locale)))?.status()).toBe(200);
            await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
            const banner = page.getByTestId('suggested-playlists-banner');
            await expect(banner).toHaveText(locale === 'ar' ? /قائمة تشغيل مقترحة واحدة/ : /1 suggested playlist/);
            await capture(page, shots, `playlists-banner-${locale}-${layout}`);
            await banner.getByTestId('suggested-playlists-review').click();
            await expect(page).toHaveURL(studio(locale, '/suggested'));
            const card = page.getByTestId('suggestion-card');
            await expect(card.getByTestId('suggestion-kind')).toHaveText(locale === 'ar' ? 'سلسلة' : 'Series');
            await expect(card.getByTestId('suggestion-meta')).toHaveText(locale === 'ar' ? new RegExp(`^${arabic(4)} مرئيات ?، ?الأرقام ${arabic(1)}–${arabic(4)}$`) : '4 videos · Numbers 1–4');
            await capture(page, shots, `suggested-${locale}-${layout}`);
            await card.getByTestId('suggestion-review-toggle').click();
            const members = card.getByTestId('suggestion-member');
            await expect(members).toHaveCount(4);
            expect(await members.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-video-id')))).toEqual(videos.slice(0, 4));
            await capture(page, shots, `suggested-review-${locale}-${layout}`);
          } finally {
            await context.close();
          }
        }
      }

      // Not now sets it aside; Show again brings it back
      {
        const { context, page } = await studioPage(browser, creator.state, 'desktop');
        try {
          await page.goto(studio('en', '/suggested'));
          await page.getByTestId('suggestion-dismiss').click();
          await expect(page.getByTestId('suggestions-empty')).toBeVisible();
          await page.getByTestId('suggestions-filter-dismissed').click();
          await page.getByTestId('suggestion-restore').click();
          await expect(page.getByTestId('suggestions-empty')).toBeVisible();
          await page.getByTestId('suggestions-filter-open').click();
          await expect(page.getByTestId('suggestion-card')).toHaveCount(1);
        } finally {
          await context.close();
        }
      }

      // Create: untick Lesson 4, name it in Arabic too, unlisted → a playlist of Lessons 1–3 in order
      let playlistId = '';
      {
        const { context, page } = await studioPage(browser, creator.state, 'desktop');
        try {
          await page.goto(studio('ar', '/suggested'));
          const card = page.getByTestId('suggestion-card');
          await card.getByTestId('suggestion-review-toggle').click();
          await card.getByTestId('suggestion-member').nth(3).click();
          await card.getByTestId('suggestion-title-en').fill('Purification');
          await card.getByTestId('suggestion-title-ar').fill('الطهارة');
          await card.getByTestId('suggestion-visibility-unlisted').click();
          await card.getByTestId('suggestion-create').click();
          const created = page.getByTestId('suggestion-created');
          await expect(created).toBeVisible({ timeout: 30_000 });
          const href = await created.getByRole('link').getAttribute('href');
          playlistId = decodeURIComponent((href ?? '').split('/').pop() ?? '');
          expect(playlistId).toBeTruthy();
          playlists.push(playlistId);
          await expect(page.getByTestId('suggestion-card')).toHaveCount(0);
        } finally {
          await context.close();
        }
      }
      const playlistUrl = CONTROL + '/__stack/r2/playlists/' + encodeURIComponent(playlistId);
      await expect.poll(async () => (await fetch(playlistUrl).then((r) => r.json())).videos, LANDS).toEqual(videos.slice(0, 3));
      const stored = await fetch(playlistUrl).then((r) => r.json());
      // Stored as flags (lib/playlists.ts playlistVisibilityFlags): unlisted = not public, unlisted
      expect(stored).toMatchObject({ isPublic: false, isUnlisted: true, titleLocalized: { en: 'Purification', ar: 'الطهارة' } });

      // The editor's picker suggests Lesson 4 as next in the series; one tap adds it
      for (const locale of ['en', 'ar'] as const) {
        for (const layout of ['desktop', 'phone'] as const) {
          const { context, page } = await studioPage(browser, creator.state, layout);
          try {
            await page.goto(studio(locale, '/' + encodeURIComponent(playlistId)));
            await page.getByTestId('playlist-add-videos').click();
            const row = page.getByTestId('picker-suggested');
            const next = row.getByTestId('picker-suggested-video').first();
            await expect(next).toHaveAttribute('data-video-id', videos[3]);
            await expect(next).toHaveAttribute('data-reason', 'next_in_series');
            await capture(page, shots, `picker-suggested-${locale}-${layout}`, row);
            // Last pass only: once added, Lesson 4 is in the playlist and no longer suggested
            if (locale === 'ar' && layout === 'phone') {
              await next.click();
              await expect(next.getByTestId('picker-suggested-add')).toBeChecked();
              await page.getByTestId('playlist-add-submit').click();
              await expect.poll(async () => (await fetch(playlistUrl).then((r) => r.json())).videos, LANDS).toEqual(videos.slice(0, 4));
            }
          } finally {
            await context.close();
          }
        }
      }
    } finally {
      await sql(`
        DELETE FROM playlist_suggest_groups WHERE channel_id = ${idSql(channel)};
        DELETE FROM playlist_suggest_decisions WHERE channel_id = ${idSql(channel)};
        DELETE FROM playlist_suggest_keys WHERE channel_id = ${idSql(channel)} OR video_id IN (${ids});
        DELETE FROM playlist_suggest_memberships WHERE channel_id = ${idSql(channel)};
        DELETE FROM playlist_suggest_videos WHERE channel_id = ${idSql(channel)} OR video_id IN (${ids});
        DELETE FROM playlist_suggest_state WHERE channel_id = ${idSql(channel)};
        DELETE FROM admin_jobs WHERE kind = 'playlist-suggest.scan' AND target_id = ${idSql(channel)};
        DELETE FROM feature_switches WHERE key = 'playlistSuggestions' AND updated_by = 'e2e-playlist-suggest';
      `);
    }
  });
  test('an older channel with seasons: no scan before, a season playlist, Arabic-only titles → separate series, Arabic names', async ({ browser, ownData }) => {
    test.setTimeout(300_000);
    const creator = await ownData.createCreator(browser, 'plseasons-' + ns());
    const channel = creator.channelIds[0];
    // The owner's report (2026-12-15), as written: ｜ (U+FF5C), ﷺ, Arabic-Indic digits, a part in (), no space before ｜
    const seasonOne = [1, 2, 3].map((n) => `أبجديات الثقافة ｜ النبي ﷺ في مكة ｜ الحلقة ${arabic(n)}`);
    const seasonTwo = [1, 2, 3].map((n) => `أبجديات الثقافة ｜ السيرة النبوية ｜ الحلقة ${arabic(n)}`);
    const ten = [
      'أبجديات الثقافة للجيل ｜ البخاري ｜ شخصيات وقدوات ٢',
      'أبجديات الثقافة للجيل ｜ الزبير بن العوام ｜ شخصيات وقدوات ٥',
      'أبجديات الثقافة للجيل ｜ العلوم الإسلامية (١) ｜ نظرة عامة',
      'أبجديات الثقافة للجيل｜ سعد بن معاذ ｜ شخصيات وقدوات ٤',
      'أبجديات الثقافة للجيل ｜ شخصيات ٠١ ｜ المهاجرون والأنصار ｜ أحمد السيد',
      'أبجديات الثقافة للجيل ｜ شخصيات ٠٢ ｜ سعد بن أبي وقاص ｜ أحمد السيد',
      'أبجديات الثقافة للجيل ｜ شخصيات ٠٣ ｜ سعيد بن المسيب ｜ أحمد السيد',
      'أبجديات الثقافة للجيل ｜ شخصيات ٠٤ ｜ زين العابدين علي بن الحسين ｜ أحمد السيد',
      'أبجديات الثقافة للجيل ｜ شخصيات ٠٥ ｜ الإمام الزهري ｜ أحمد السيد',
      'أبجديات الثقافة للجيل ｜ عبد الله بن المبارك ｜ شخصيات وقدوات ١',
    ];
    const titles = [...seasonOne, ...seasonTwo, ...ten];
    const videos: string[] = [];
    for (const [index] of titles.entries()) videos.push((await ownData.initiateVideo(creator.user, channel, { title: `Seed ${index}`, size: 1024, isPublic: true })).id);
    const ids = videos.map(idSql).join(',');
    const shots = process.env.PLAYLIST_SUGGEST_REVIEW_SHOTS;
    if (shots) await mkdir(shots, { recursive: true });
    const studio = (locale: string, path = '') => `${target().web}/${locale}/studio/${channel}/playlists${path}`;
    try {
      await setSwitch(true);
      // Stored before suggestions existed: written straight to the bucket (no write hook, no scan), each with
      // only its Arabic main title, as older uploads are
      for (const [index, id] of videos.entries()) {
        const url = CONTROL + '/__stack/r2/videos/' + encodeURIComponent(id);
        const record = await (await fetch(url)).json();
        const seeded = await fetch(url, {
          method: 'PUT', body: JSON.stringify({
            ...record, uploadStatus: 'ready', isDraft: false, duration: 900 + index, title: titles[index], titleLocalized: {},
          }),
        });
        expect(seeded.ok, await seeded.text()).toBe(true);
      }
      // Season one already has its playlist
      await ownData.createPlaylist(creator.user, channel, { title: 'أبجديات الثقافة ｜ النبي ﷺ في مكة', videoIds: videos.slice(0, 3) });
      await sql(`DELETE FROM playlist_suggest_state WHERE channel_id = ${idSql(channel)}`);

      // Studio › Playlists: the entry is there before any search, and the visit starts the full scan
      const expected = ['أبجديات الثقافة ｜ السيرة النبوية', 'أبجديات الثقافة للجيل ｜ شخصيات', 'أبجديات الثقافة للجيل ｜ شخصيات وقدوات'];
      {
        const { context, page } = await studioPage(browser, creator.state, 'desktop');
        try {
          expect((await page.goto(studio('en')))?.status()).toBe(200);
          const banner = page.getByTestId('suggested-playlists-banner');
          await expect(banner).toBeVisible();
          await capture(page, shots, 'older-channel-banner-first-visit-en-desktop');
          await expect(banner).toHaveAttribute('data-state', 'ready', LANDS);
          await expect(banner).toHaveText(/3 suggested playlists/);
        } finally {
          await context.close();
        }
      }
      const listed = await (await apiFetch(creator.user, '/api/v1/playlist-suggestions?channelId=' + channel)).json();
      const items = listed.data.items as Array<{ id: string; kind: string; title: string; titleEn: string | null; titleAr: string | null; memberCount: number; numbers: unknown }>;
      expect(items.map((i) => i.titleAr).sort()).toEqual([...expected].sort());
      expect(items.every((i) => i.kind === 'series' && i.titleEn === null)).toBe(true);
      const byName = Object.fromEntries(items.map((i) => [i.titleAr, i]));
      expect(byName[expected[1]]).toMatchObject({ memberCount: 5, numbers: { first: 1, last: 5 } });
      expect(byName[expected[2]]).toMatchObject({ memberCount: 4, numbers: { first: 1, last: 5 } });
      // In number order, the gap (3) left as it is
      const detail = await (await apiFetch(creator.user, `/api/v1/playlist-suggestions/${byName[expected[2]].id}?channelId=${channel}`)).json();
      expect(detail.data.members.map((m: { id: string }) => m.id)).toEqual([videos[6 + 9], videos[6 + 0], videos[6 + 3], videos[6 + 1]]);
      expect(detail.data.members.map((m: { number: number }) => m.number)).toEqual([1, 2, 4, 5]);

      for (const locale of ['en', 'ar'] as const) {
        for (const layout of ['desktop', 'phone'] as const) {
          const { context, page } = await studioPage(browser, creator.state, layout);
          try {
            expect((await page.goto(studio(locale)))?.status()).toBe(200);
            await expect(page.getByTestId('suggested-playlists-banner')).toHaveAttribute('data-state', 'ready');
            await capture(page, shots, `older-channel-playlists-${locale}-${layout}`);
            await page.goto(studio(locale, '/suggested'));
            await expect(page.getByTestId('suggestion-card')).toHaveCount(3);
            await capture(page, shots, `older-channel-suggested-${locale}-${layout}`);
            const card = page.getByTestId('suggestion-card').filter({ hasText: 'شخصيات وقدوات' });
            await card.getByTestId('suggestion-review-toggle').click();
            // The Arabic name in the Arabic field, the English field left empty
            await expect(card.getByTestId('suggestion-title-ar')).toHaveValue(expected[2]);
            await expect(card.getByTestId('suggestion-title-en')).toHaveValue('');
            await expect(card.getByTestId('suggestion-member')).toHaveCount(4);
            await capture(page, shots, `older-channel-create-form-${locale}-${layout}`);
          } finally {
            await context.close();
          }
        }
      }
    } finally {
      await sql(`
        DELETE FROM playlist_suggest_groups WHERE channel_id = ${idSql(channel)};
        DELETE FROM playlist_suggest_decisions WHERE channel_id = ${idSql(channel)};
        DELETE FROM playlist_suggest_keys WHERE channel_id = ${idSql(channel)} OR video_id IN (${ids});
        DELETE FROM playlist_suggest_memberships WHERE channel_id = ${idSql(channel)};
        DELETE FROM playlist_suggest_videos WHERE channel_id = ${idSql(channel)} OR video_id IN (${ids});
        DELETE FROM playlist_suggest_state WHERE channel_id = ${idSql(channel)};
        DELETE FROM admin_jobs WHERE kind = 'playlist-suggest.scan' AND target_id = ${idSql(channel)};
        DELETE FROM feature_switches WHERE key = 'playlistSuggestions' AND updated_by = 'e2e-playlist-suggest';
      `);
    }
  });
});
