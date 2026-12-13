import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from './support/fixtures';
import { ADMIN_WEB_URL, LOCAL_STACK, storageStatePath } from './support/env';
import { stackSql } from './support/local-stack';
import { setPreferences } from './support/ui';

const db = 'al-ummah-now-reports';
const sql = (statement: string) => stackSql(db, statement);
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const shotRoot = process.env.RELEASE_NOTES_REVIEW_SHOTS;

test.describe('Videos admin release notes', () => {
  test.skip(!LOCAL_STACK || !['localhost', '127.0.0.1'].includes(new URL(ADMIN_WEB_URL).hostname), 'Seeds release history on the local stack');
  test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' } });
  test('shows a linked release, its technical record, editorial copy and indexing history', async ({ page }) => {
    test.setTimeout(shotRoot ? 180_000 : 120_000);
    await page.goto('/release-notes');
    await page.getByRole('button', { name: 'Check now' }).click();
    await expect.poll(async () => (await sql("SELECT COUNT(*) AS count FROM release_notes WHERE repo = 'AlUmmahNow' AND tag = 'v2026.12.12.5' AND json_extract(payload, '$.technical[0].pr') = 2509"))[0]?.count).toBe(2);
    const tag = 'v-test-' + crypto.randomUUID().slice(0, 8);
    const at = new Date().toISOString();
    const job = 'AlUmmahNow:' + tag;
    const historicJobs = Array.from({ length: 6 }, (_, i) => ({
      id: `${job}:archive-${i}`, tag: `v2026.11.0${i + 2}`,
    }));
    const notes = {
      summary: { en: 'Finding releases is easier.', ar: 'أصبح العثور على الإصدارات أسهل.' },
      highlights: [{ en: 'Search now finds release summaries.', ar: 'يعثر البحث الآن على ملخصات الإصدارات.', kind: 'improved' }],
      technical: [{ pr: 2509, title: 'Index release summaries', url: 'https://github.com/Al-Ummah-Now/AlUmmahNow/pull/2509', area: 'admin-web' }],
      migrations: ['apps/admin-api/migrations/0066_release_notes.sql'],
      deployed: [{ app: 'admin-web', worker: 'al-ummah-admin-web', version: 'local-build' }],
      githubUrl: `https://github.com/Al-Ummah-Now/AlUmmahNow/releases/tag/${tag}`,
      compareUrl: `https://github.com/Al-Ummah-Now/AlUmmahNow/compare/v2026.12.12.4...${tag}`,
    };
    const device = { ...notes, summary: { en: 'Studio uploads are more reliable.', ar: 'أصبح رفع المرئيات في الاستوديو أكثر موثوقية.' }, platforms: ['windows', 'linux'] };
    await sql(`
      INSERT INTO release_notes (repo, tag, product, published_at, status, payload) VALUES
        ('AlUmmahNow', ${quote(tag)}, 'admin', ${quote(at)}, 'live', ${quote(JSON.stringify(notes))}),
        ('AlUmmahNow', ${quote(tag)}, 'site', ${quote(at)}, 'rolled-back', ${quote(JSON.stringify({ ...notes, rollbackReason: 'The release interrupted video playback.' }))}),
        ('AlUmmahNowDesktop', ${quote(tag)}, 'studio', ${quote(at)}, 'superseded', ${quote(JSON.stringify(device))});
      INSERT INTO release_notes_jobs (id, repo, tag, revision, state, attempt, reason, updated_at)
        VALUES (${quote(job)}, 'AlUmmahNow', ${quote(tag)}, 'test', 'failed', 5, 'GitHub returned HTTP 503', ${quote(at)});
      INSERT INTO release_notes_jobs (id, repo, tag, revision, state, attempt, reason, updated_at) VALUES
        ${historicJobs.map(({ id, tag: oldTag }) => `(${quote(id)}, 'AlUmmahNow', ${quote(oldTag)}, 'test', 'failed', 5, 'GitHub returned HTTP 429', ${quote(at)})`).join(',')};
      INSERT INTO release_notes_job_log (job_id, state, attempt, reason, created_at)
        VALUES (${quote(job)}, 'failed', 5, 'GitHub returned HTTP 503', ${quote(at)});
      INSERT INTO admin_notifications (event_key, category, detail, href, created_at) VALUES (
        ${quote('test:' + tag)}, 'releases', ${quote(JSON.stringify({ product: 'admin', repo: 'AlUmmahNow', tag, count: 1 }))},
        ${quote('/release-notes?product=admin#' + tag)}, ${quote(at)});
    `);
    try {
      if (shotRoot) await mkdir(shotRoot, { recursive: true });
      const modes = shotRoot ? [
        ['en', 'desktop', 'dark'], ['ar', 'desktop', 'dark'], ['en', 'phone', 'dark'],
        ['ar', 'phone', 'dark'], ['en', 'desktop', 'light'],
      ] as const : [['en', 'desktop', 'dark']] as const;
      for (const [locale, size, theme] of modes) {
        const ar = locale === 'ar';
        await setPreferences(page, { locale, theme });
        await page.setViewportSize(size === 'phone' ? { width: 390, height: 844 } : { width: 1440, height: 960 });
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        const screenshot = async (state: string) => {
          if (shotRoot) await page.screenshot({ path: join(shotRoot, `AlUmmahNow-admin-${state}-${locale}-${size}-${theme}.png`), animations: 'disabled', fullPage: true });
        };
        const releaseUrl = '/release-notes?product=admin#' + tag;
        if (shotRoot) {
          let finishLoading!: () => void;
          const loading = new Promise<void>((resolve) => { finishLoading = resolve; });
          await page.route('**/release-notes?product=admin', async (route) => {
            if (route.request().method() === 'POST') await loading;
            await route.continue();
          });
          try {
            await page.goto(releaseUrl);
            await expect(page.getByText(ar ? 'جارٍ تحميل ملاحظات الإصدار…' : 'Loading release notes…')).toBeVisible();
            await screenshot('loading');
          } finally {
            finishLoading();
            await page.unrouteAll({ behavior: 'wait' });
          }
        } else {
          await page.goto(releaseUrl);
        }
        await expect(page.locator('html')).toHaveAttribute('dir', ar ? 'rtl' : 'ltr');
        const card = page.locator(`article[id="${tag}"]`);
        await expect(card.getByText(notes.summary[locale], { exact: true })).toBeVisible();
        await screenshot('release');
        await card.getByText(ar ? 'التفاصيل الفنية' : 'Technical details', { exact: true }).click();
        await expect(card.getByRole('link', { name: '#2509 Index release summaries' })).toBeVisible();
        await expect(card.getByRole('link', { name: ar ? 'الإصدار على غيت هب' : 'GitHub release' })).toBeVisible();
        await expect(card.getByRole('link', { name: '#2509 Index release summaries' }).locator('xpath=ancestor::ul')).toHaveAttribute('dir', 'ltr');
        const archiveAdmin = page.locator('article[id="v2026.12.12.5"]');
        await expect(archiveAdmin.getByText(ar ? /مقارنة المرئيات المكررة جنبًا إلى جنب/ : /Review duplicate videos side by side/)).toBeVisible();
        if (shotRoot) {
          await archiveAdmin.getByText(ar ? 'التفاصيل الفنية' : 'Technical details', { exact: true }).click();
          await expect(archiveAdmin.getByRole('link', { name: /#2509/ })).toBeVisible();
          await page.evaluate(() => window.scrollTo(0, 0));
          await screenshot('technical');
        }
        await card.getByRole('button', { name: ar ? 'عدّل الملخص وأبرز التغييرات' : 'Edit summary and highlights' }).click();
        await expect(card.getByRole('textbox', { name: ar ? 'الملخص بالعربية' : 'Arabic summary' })).toBeVisible();
        await screenshot('editor');

        if (shotRoot) {
          const draft = card.getByRole('textbox', { name: ar ? 'الملخص بالعربية' : 'Arabic summary' });
          await draft.fill('أصبح البحث في سجل الإصدارات أسهل.');
          await page.route('**/api/build-version', (route) => route.fulfill({ json: { version: tag, commit: tag } }));
          await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          const reload = page.getByRole('button', { name: ar ? 'أعِد التحميل' : 'Reload', exact: true });
          await expect(reload).toBeVisible();
          await screenshot('reload');
          await reload.click();
          await expect(page.getByTestId('version-reload-confirm-dialog')).toBeVisible();
          await screenshot('reload-confirm');
          await page.getByTestId('version-reload-confirm-cancel').click();
          await page.unroute('**/api/build-version');
        } else {
          await card.getByRole('textbox', { name: 'English summary' }).fill('The release history is easier to search.');
          await card.getByRole('button', { name: 'Save', exact: true }).click();
          // React keeps a controlled textarea's text in step with its value, so the text alone matches the editor
          // before the save lands: the editor closes only once it has, then the card shows the saved copy.
          await expect(card.getByRole('textbox', { name: 'English summary' })).toBeHidden();
          await expect(card.getByText('The release history is easier to search.', { exact: true })).toBeVisible();
          const audit = await stackSql(db, `SELECT id FROM site_settings_log WHERE key = ${quote('release-notes:AlUmmahNow:' + tag + ':admin')}`);
          expect(audit).toHaveLength(1);
        }

        if (shotRoot) {
          await page.goto('/release-notes?product=site#' + tag);
          await expect(page.locator(`article[id="${tag}"]`).getByText(ar ? 'تم التراجع عنه' : 'Rolled back', { exact: true })).toBeVisible();
          const archiveSite = page.locator('article[id="v2026.12.12.4"]');
          await expect(archiveSite.getByText(ar ? /يساعدك الاستوديو على مراجعة المرئيات المكررة/ : /Studio helps you review duplicate videos/)).toBeVisible();
          await screenshot('site-history');
        }
        await page.goto(`/release-notes?product=devices&repo=AlUmmahNowDesktop&app=studio&job=${encodeURIComponent(job)}#${tag}`);
        await expect(page.getByText(device.summary[locale], { exact: true })).toBeVisible();
        await expect(page.getByText(ar ? 'تطبيق سطح المكتب' : 'Desktop app', { exact: true })).toBeVisible();
        await expect(page.getByText(ar ? 'ويندوز ولينكس' : 'Windows and Linux', { exact: true })).toBeVisible();
        await expect(page.getByText(ar ? 'حلّ محله إصدار أحدث' : 'Superseded', { exact: true })).toBeVisible();
        const jobRow = page.locator('summary').filter({ hasText: tag }).locator('..');
        await expect(jobRow.getByText(ar ? 'تعذّر الوصول إلى مصدر الإصدار.' : 'The release source could not be reached.', { exact: false })).toBeVisible();
        await expect(jobRow.getByText('GitHub returned HTTP 503', { exact: true })).not.toBeVisible();
        await screenshot('devices-jobs');
        await jobRow.getByText(ar ? 'السجلات' : 'Logs', { exact: true }).click();
        await expect(jobRow.getByText('GitHub returned HTTP 503', { exact: true })).toBeVisible();
        await screenshot('job-logs');
        const jobsPanel = page.locator('#release-index-jobs');
        await expect(jobsPanel.locator(':scope > details > ul > li')).toHaveCount(5);
        await jobsPanel.getByRole('link', { name: ar ? /^اعرض كل المهام/ : /^Show all jobs/ }).click();
        await expect(jobsPanel.locator(':scope > details > ul > li').nth(5)).toBeVisible();
        await screenshot('all-jobs');
        await jobsPanel.getByRole('link', { name: ar ? 'المهام الأخيرة' : 'Recent jobs' }).click();
        const search = page.getByRole('searchbox');
        await search.fill('no results ' + tag);
        await search.press('Enter');
        await expect(page.getByText(ar ? 'لم يُعثر على إصدارات.' : 'No releases found.')).toBeVisible();
        await screenshot('empty');
        await page.getByRole('button', { name: ar ? /^الإشعارات/ : /^Notifications/, exact: false }).click();
        const notice = page.getByRole('link').filter({ hasText: tag });
        await expect(notice).toBeVisible();
        await expect(notice.locator('bdi')).toHaveAttribute('dir', 'ltr');
        if (shotRoot) await page.screenshot({ path: join(shotRoot, `AlUmmahNow-admin-notification-${locale}-${size}-${theme}.png`), animations: 'disabled' });
      }
    } finally {
      await sql(`
        DELETE FROM admin_notifications WHERE event_key = ${quote('test:' + tag)};
        DELETE FROM release_notes_jobs WHERE id IN (${[job, ...historicJobs.map(({ id }) => id)].map(quote).join(',')});
        DELETE FROM release_notes WHERE tag = ${quote(tag)};
        DELETE FROM site_settings_log WHERE key = ${quote('release-notes:AlUmmahNow:' + tag + ':admin')};
      `);
    }
  });
});
