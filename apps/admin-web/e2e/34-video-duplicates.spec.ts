import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from './support/fixtures';
import { ADMIN_WEB_URL, LOCAL_STACK, storageStatePath } from './support/env';
import { stackR2, stackSql } from './support/local-stack';
import { openPressedAt } from './support/press-moment';
import { setPreferences } from './support/ui';

const DB = 'al-ummah-now-search';
const local = LOCAL_STACK && /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(ADMIN_WEB_URL);
const sql = (statement: string) => stackSql(DB, statement);

test.describe('Videos admin duplicate review', () => {
  test.skip(!local, 'Seeds isolated video and group records on the loopback stack');
  test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' } });
  test('filters cross-channel matches, compares them without removal and hides while off', async ({ page }) => {
    test.setTimeout(180_000);
    const key = crypto.randomUUID().slice(0, 8);
    const groupId = 'duplicate-cross-' + key;
    const ids = [`video-a-${key}`, `video-b-${key}`];
    const channels = [`channel-a-${key}`, `channel-b-${key}`];
    const at = new Date().toISOString();
    const switchOwner = 'admin-duplicates-' + key;
    const set = (enabled: boolean) => sql(`
      INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at)
      VALUES ('duplicates', ${Number(enabled)}, 1, '${switchOwner}', '${at}')
      ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, version = feature_switches.version + 1,
      updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `);
    await page.route('https://images.alummahnow.net/__e2e/duplicates-' + key + '-*.jpg', (route) => route.fulfill({
      path: join(__dirname, '../../web/e2e/test-fixtures/e2e-thumbnail.jpg'), contentType: 'image/jpeg',
    }));
    try {
      await set(false);
      expect((await page.goto('/videos/duplicates'))?.status()).toBe(404);
      await page.goto('/videos');
      await expect(page.getByTestId('videos-duplicates-link')).toHaveCount(0);

      await sql(`INSERT INTO duplicate_groups (id, scope_key, channel_id, group_key, confidence, signal, member_count)
        VALUES ('${groupId}', 'admin:cross-channel', NULL, '${key}', 'exact', 'content_hash', 2)`);
      for (const [index, id] of ids.entries()) {
        const channel = channels[index];
        const video = await stackR2('PUT', 'videos', id, {
          id, userId: 'fixture-owner-' + key, channelId: channel, uploadStatus: 'ready', isPublic: true,
          title: index ? 'Evening reflection' : 'Sunrise reflection',
          titleLocalized: index ? { en: 'Evening reflection', ar: 'تأمل عند المساء' } : { en: 'Sunrise reflection', ar: 'تأمل عند الشروق' },
          dateCreated: at, dateModified: at, duration: 30, views: 0,
          fileSize: 314573, thumbnailUrl: 'https://images.alummahnow.net/__e2e/duplicates-' + key + '-' + index + '.jpg',
        });
        const parent = await stackR2('PUT', 'channels', channel, {
          id: channel, userId: 'fixture-owner-' + key, name: index ? 'Evening channel' : 'Morning channel',
          nameLocalized: index ? { en: 'Evening channel', ar: 'قناة المساء' } : { en: 'Morning channel', ar: 'قناة الصباح' },
        });
        expect(video.ok).toBe(true);
        expect(parent.ok).toBe(true);
        await sql(`
          INSERT INTO duplicate_scan_state (channel_id, last_scanned_at) VALUES ('${channel}', '${at}');
          INSERT INTO duplicate_evidence(video_id, channel_id, source_revision, input_revision, evidence_revision, content_hash, evidence_json, indexed_at)
          VALUES ('${id}', '${channel}', '1', '${key}', '${key}', '${key}', '{"contentHash":"${key}","titles":[]}', '${at}');
          INSERT INTO duplicate_group_members(group_id, video_id, channel_id, evidence_revision)
          VALUES ('${groupId}', '${id}', '${channel}', '${key}');
        `);
      }
      await set(true);
      // The page and the videos API read the switch in different workers. The
      // direct SQL write leaves the API's 30-second switch cache intact.
      await expect.poll(async () => {
        const response = await page.request.get('/api/content/duplicates/groups');
        const status = response.status();
        await response.dispose();
        return status;
      }, { timeout: 65_000, intervals: [1000, 2000, 5000] }).toBe(200);
      await expect.poll(async () => (await page.goto('/videos/duplicates'))?.status(), { timeout: 65_000, intervals: [1000, 2000, 5000] }).toBe(200);
      const directory = process.env.DUPLICATES_REVIEW_SHOTS;
      if (directory) await mkdir(directory, { recursive: true });
      for (const locale of ['en', 'ar'] as const) {
        const ar = locale === 'ar';
        for (const device of ['desktop', 'phone'] as const) {
          await page.setViewportSize(device === 'phone' ? { width: 390, height: 844 } : { width: 1440, height: 960 });
          for (const theme of (directory ? ['dark', 'light'] as const : ['dark'] as const)) {
            await setPreferences(page, { locale, theme });
            await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
            await page.goto('/videos/duplicates');
            await expect(page.locator('html')).toHaveAttribute('dir', ar ? 'rtl' : 'ltr');
            const panel = page.getByTestId('admin-duplicates');
            await panel.getByRole('button', { name: ar ? 'تكرارات عبر القنوات' : 'Cross-channel matches' }).click();
            await expect(panel.getByText(ar ? 'قناة الصباح' : 'Morning channel')).toBeVisible();
            await expect(panel.getByTestId('admin-duplicates-last-scanned')).toContainText(ar ? 'آخر فحص' : 'Last scanned');
            await expect(panel.getByTestId('admin-duplicate-thumbnail')).toHaveCSS('background-image', /__e2e\/duplicates-/);
            if (directory) await page.screenshot({
              path: join(directory, `admin-duplicates-${locale}-${device}-${theme}.png`), fullPage: true, animations: 'disabled',
            });
            await panel.getByRole('button', { name: ar ? 'مقارنة المرئيات' : 'Compare videos' }).click();
            await expect(panel.getByRole('heading', { level: 1, name: ar ? 'مقارنة المرئيات' : 'Compare videos' })).toBeVisible();
            await expect(panel.getByRole('heading', { name: ar ? 'تأمل عند الشروق' : 'Sunrise reflection' })).toBeVisible();
            await expect(panel.getByRole('heading', { name: ar ? 'تأمل عند المساء' : 'Evening reflection' })).toBeVisible();
            await expect(panel.getByText(ar ? '٠٫٣ ميغابايت' : '0.3 MB', { exact: true })).toHaveCount(2);
            await expect(panel.getByTestId('admin-duplicate-thumbnail')).toHaveCount(2);
            await expect(panel.getByRole('button', { name: ar ? 'انقل إلى سلة المحذوفات' : 'Move to trash' })).toHaveCount(0);
            if (device === 'phone') await expect(panel.getByTestId('admin-duplicate-actions')).toBeInViewport();
            if (directory) await page.screenshot({
              path: join(directory, `admin-compare-${locale}-${device}-${theme}.png`), fullPage: true, animations: 'disabled',
            });
          }
        }
      }
      // A press before the page is ready is answered too: the list follows the address
      await setPreferences(page, { locale: 'en' });
      for (const moment of ['before', 'gap', 'gap', 'gap'] as const) {
        const own = await openPressedAt(page, '/videos/duplicates', moment, 'Cross-channel matches');
        await expect(own.getByRole('button', { name: 'Within-channel matches' })).toBeVisible();
        await expect(own.getByTestId('admin-duplicates').getByText('Morning channel')).toBeVisible();
        await own.close();
      }
    } finally {
      await sql(`
        DELETE FROM duplicate_group_members WHERE group_id = '${groupId}';
        DELETE FROM duplicate_groups WHERE id = '${groupId}';
        DELETE FROM duplicate_scan_state WHERE channel_id IN ('${channels.join("','")}');
        DELETE FROM duplicate_evidence WHERE video_id IN ('${ids.join("','")}');
        DELETE FROM feature_switches WHERE key = 'duplicates' AND updated_by = '${switchOwner}';
      `);
      await Promise.all([
        ...ids.map((id) => stackR2('DELETE', 'videos', id)),
        ...channels.map((id) => stackR2('DELETE', 'channels', id)),
      ]);
    }
  });
});
