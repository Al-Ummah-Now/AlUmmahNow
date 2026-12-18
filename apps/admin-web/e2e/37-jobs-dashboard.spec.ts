/**
 * Operations › Jobs, the live dashboard (docs/admin/JOBS-DASHBOARD.md):
 *
 * - JD-01 with the switch off the page is the earlier list; on, it is the dashboard. Its numbers, its list with
 *   the filters in the address, and the earlier page's links.
 * - JD-02 a job that changes in its source shows here over the websocket, without a reload.
 * - JD-03 a failed job: the Reason, the current attempt's log only, the attempt before it on request, the export,
 *   and Back to the list it was opened from.
 * - JD-04 Retry and Cancel are there only for a pipeline turned on. A refused Retry says why, Cancel asks first;
 *   Retry all failed waits for a pipeline and asks with the count.
 * - JD-05 offline: the last reading stays, with its time, and nothing can be changed from it.
 * - With JOBS_DASHBOARD_REVIEW_SHOTS set: screenshots of every pipeline, en and ar, desktop and phone.
 *
 * Data: rows of one throwaway channel in short_suggestion_runs, caption_jobs and content_ownership, written to the
 * stack's search database; their own triggers and the jobs queue bring them here, as in production. Local stack only.
 * Its channel and videos are stored in R2 too, and their names indexed as the index writes them: an ownership pass
 * (an admin Videos or Channels list in a spec beside this one queues one) prunes every row its bucket does not hold.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { ADMIN_WEB_URL, LOCAL_STACK, STACK_CONTROL_URL, storageStatePath } from './support/env';
import { OWNERSHIP_ADMIN_COLS, stackR2, stackSql } from './support/local-stack';
import { pickOption, setPreferences } from './support/ui';

const SEARCH = 'al-ummah-now-search';
const REPORTS = 'al-ummah-now-reports';
const ACTIONS_KEY = 'jobs-dashboard-actions';
const local = LOCAL_STACK && /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(ADMIN_WEB_URL);
// SQL literal for the seeded values (ids are generated here; titles are fixed strings)
const q = (v: string | number | null) => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${v.replace(/'/g, "''")}'`);
const insert = (table: string, row: Record<string, string | number | null>) => `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(q).join(', ')})`;

/** A message for admin-api's jobs consumer, as a worker sends it */
async function send(message: unknown): Promise<void> {
  const res = await fetch(`${STACK_CONTROL_URL}/__stack/queue/admin-api/JOBS_QUEUE`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message) });
  if (!res.ok) throw new Error(`jobs queue -> ${res.status} ${await res.text()}`);
}
/** A change to a source, and the poke its worker sends after it */
async function change(sql: string): Promise<void> {
  await stackSql(SEARCH, sql);
  await send({ v: 1, type: 'poke', db: 'search' });
}

const SWITCHES = ['jobsDashboard', 'jobsDashboardActions'] as const;
type SwitchRow = { key: string; enabled: number; version: number; updated_by: string; updated_at: string };
async function switches(on: readonly (typeof SWITCHES)[number][]): Promise<void> {
  const at = new Date().toISOString();
  for (const key of SWITCHES) {
    await stackSql(
      SEARCH,
      `${insert('feature_switches', { key, enabled: Number(on.includes(key)), version: 1, updated_by: 'jobs-dashboard-e2e', updated_at: at })}
       ON CONFLICT (key) DO UPDATE SET enabled = excluded.enabled, version = feature_switches.version + 1, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    );
  }
}
/** The workers read the switches again after 30 seconds */
const opened = async (page: Page, url: string, dashboard: boolean) =>
  expect(async () => {
    await page.goto(url);
    await expect(page.getByTestId('jobs-dashboard')).toHaveCount(dashboard ? 1 : 0, { timeout: 2_000 });
  }).toPass({ timeout: 60_000, intervals: [2_000] });

test.describe('Videos admin live jobs dashboard', () => {
  test.skip(!local, 'Turns global switches on and seeds job rows on the loopback stack');
  test.describe.configure({ mode: 'serial' });
  test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' }, timezoneId: 'America/New_York', viewport: { width: 1440, height: 960 } });

  let before: SwitchRow[] = [];
  let actionsBefore: { value: string } | undefined;
  test.beforeAll(async () => {
    before = await stackSql<SwitchRow>(SEARCH, `SELECT * FROM feature_switches WHERE key IN (${SWITCHES.map(q).join(', ')})`);
    [actionsBefore] = await stackSql<{ value: string }>(REPORTS, `SELECT value FROM site_settings WHERE key = ${q(ACTIONS_KEY)}`);
  });
  test.afterAll(async () => {
    await stackSql(SEARCH, `DELETE FROM feature_switches WHERE key IN (${SWITCHES.map(q).join(', ')})`);
    for (const row of before) await stackSql(SEARCH, insert('feature_switches', { ...row }));
    await stackSql(REPORTS, `DELETE FROM site_settings WHERE key = ${q(ACTIONS_KEY)}`);
    if (actionsBefore) await stackSql(REPORTS, insert('site_settings', { key: ACTIONS_KEY, value: actionsBefore.value, updated_by: 'jobs-dashboard-e2e', updated_at: new Date().toISOString() }));
  });

  test('shows every job live, with its reason and attempts, and retries and cancels what it may', async ({ page, context }) => {
    test.setTimeout(300_000);
    const key = crypto.randomUUID().slice(0, 8);
    const channel = `e2e-jobs-ch-${key}`;
    const id = (name: string) => `e2e-jobs-${name}-${key}`;
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const run = (name: string, minutes: number) => ({
      id: id(name), channel_id: channel, owner_id: id('owner'), video_id: id(`v-${name}`), requested_by: id('owner'), trigger: 'manual', status: 'analyzing', attempt: 1, created_at: ago(minutes), updated_at: ago(minutes),
    });
    const titles = [['ready', 'Gardens of Andalusia'], ['failed', 'The night sky'], ['working', 'A moment of reflection'], ['captions', 'Ink and paper']] as const;
    // As the ownership index writes a row: seen now, admin_cols = OWNERSHIP_ADMIN_COLS (OWNERSHIP_ADMIN_COLS_VERSION in shared-types
    // search/ownership.ts). An older value marks the whole admin index stale, so the next admin list rebuilds it
    const indexed = (kind: 'video' | 'channel', itemId: string, text: string) => {
      const ms = Date.now();
      return `INSERT OR REPLACE INTO content_ownership (kind, id, owner_id, channel_id, admin_title, admin_cols, created_at, updated_at, indexed_at) VALUES (${[kind, itemId, id('owner'), channel, text, OWNERSHIP_ADMIN_COLS, ms, ms, ms].map(q).join(', ')})`;
    };
    const row = (name: string, src = 'short_run') => page.locator(`[data-testid="job-row"][data-job="${src}:${id(name)}"]`);
    try {
      // JD-01 off: the earlier page
      await setPreferences(page, { locale: 'en', theme: 'dark' });
      await switches([]);
      await opened(page, '/operations/jobs', false);
      await expect(page.getByTestId('ops-tab-jobs')).toHaveAttribute('aria-current', 'page');

      const at = new Date().toISOString();
      expect((await stackR2('PUT', 'channels', channel, { id: channel, userId: id('owner'), name: 'Open Library', dateCreated: at, dateModified: at })).ok).toBe(true);
      await stackSql(SEARCH, indexed('channel', channel, 'Open Library'));
      for (const [name, text] of titles) {
        expect((await stackR2('PUT', 'videos', id(`v-${name}`), { id: id(`v-${name}`), title: text, userId: id('owner'), channelId: channel, dateCreated: at, dateModified: at, comments: [], likes: [] })).ok).toBe(true);
        await stackSql(SEARCH, indexed('video', id(`v-${name}`), text));
      }
      await stackSql(SEARCH, insert('short_suggestion_runs', run('ready', 30)));
      await stackSql(SEARCH, `UPDATE short_suggestion_runs SET status = 'ready', completed_at = ${q(ago(28))}, updated_at = ${q(ago(28))} WHERE id = ${q(id('ready'))}`);
      // Failed, retried by its creator, failed again
      await stackSql(SEARCH, insert('short_suggestion_runs', run('failed', 25)));
      await stackSql(SEARCH, `UPDATE short_suggestion_runs SET status = 'failed', error = 'captions_failed', completed_at = ${q(ago(24))}, updated_at = ${q(ago(24))} WHERE id = ${q(id('failed'))}`);
      await stackSql(SEARCH, `UPDATE short_suggestion_runs SET status = 'analyzing', error = NULL, round = 2, completed_at = NULL, updated_at = ${q(ago(20))} WHERE id = ${q(id('failed'))}`);
      await stackSql(SEARCH, `UPDATE short_suggestion_runs SET status = 'failed', error = 'ai_failed', completed_at = ${q(ago(19))}, updated_at = ${q(ago(19))} WHERE id = ${q(id('failed'))}`);
      await stackSql(SEARCH, insert('short_suggestion_runs', run('working', 2)));
      await change(insert('caption_jobs', { id: id('captions'), video_id: id('v-captions'), channel_id: channel, kind: 'transcribe', status: 'queued', idempotency_key: id('captions'), subject_id: id('owner'), requested_by: id('owner'), language: 'ar', provider: 'e2e', model: 'e2e', created_at: ago(1), updated_at: ago(1) }));

      // JD-01 on: this channel's jobs, named, newest first, and the totals
      await switches(SWITCHES);
      await opened(page, `/operations/jobs?channel=${channel}`, true);
      await expect(page.getByTestId('job-row')).toHaveCount(4);
      await expect(page.getByTestId('job-row').first()).toHaveAttribute('data-job', `caption:${id('captions')}`);
      await expect(row('failed')).toContainText('The night sky');
      await expect(row('failed')).toContainText('Open Library');
      await expect(row('failed')).toContainText('The AI step failed');
      await expect(page.getByTestId('jobs-throughput-value')).not.toHaveText('0');
      await expect(page.getByTestId('jobs-count-shorts-failed')).toBeVisible();
      await page.getByTestId('jobs-pipelines-all').click();
      await expect(page.locator('[data-testid^="jobs-pipeline-"]')).toHaveCount(16);
      await pickOption(page.getByTestId('jobs-filter-state'), 'failed');
      await expect(page).toHaveURL(new RegExp(`channel=${channel}.*state=failed|state=failed.*channel=${channel}`));
      await expect(page.getByTestId('job-row')).toHaveCount(1);
      await page.goBack();
      await expect(page.getByTestId('job-row')).toHaveCount(4);

      // JD-02 the job moves in its source; the page follows, the same document
      await expect(page.getByTestId('jobs-dashboard')).toHaveAttribute('data-live', 'true', { timeout: 30_000 });
      await page.evaluate(() => { (window as { liveSpecDocument?: boolean }).liveSpecDocument = true; });
      await expect(row('captions', 'caption')).toHaveAttribute('data-state', 'queued');
      await change(`UPDATE caption_jobs SET status = 'transcribing', attempts = 1, updated_at = ${q(ago(0))} WHERE id = ${q(id('captions'))}`);
      await expect(row('captions', 'caption')).toHaveAttribute('data-state', 'running', { timeout: 20_000 });
      expect(await page.evaluate(() => (window as { liveSpecDocument?: boolean }).liveSpecDocument), 'no reload').toBe(true);

      // JD-03 the failed job
      await row('failed').getByTestId('job-open').click();
      const details = page.getByTestId('job-details');
      await expect(page.getByTestId('job-title')).toHaveText('The night sky');
      await expect(page.getByTestId('job-reason')).toContainText('The AI step failed');
      await expect(details.getByTestId('job-lines')).toHaveCount(1);
      await expect(details.getByTestId('job-lines')).not.toContainText('Captions');
      await expect(page.getByTestId('job-old-attempt')).toHaveCount(0);
      await page.getByTestId('job-previous').locator('summary').click();
      await expect(page.getByTestId('job-old-attempt')).toHaveCount(1);
      await page.getByTestId('job-old-attempt').getByRole('button').click();
      await expect(details.getByTestId('job-lines')).toHaveCount(2);
      await expect(page.getByTestId('job-source')).toHaveAttribute('href', new RegExp(`/operations/shorts-jobs/runs/${id('failed')}`));
      const download = page.waitForEvent('download');
      await page.getByTestId('job-export').click();
      const file = JSON.parse(await (await (await download).createReadStream()).toArray().then((c) => Buffer.concat(c).toString())) as Record<string, unknown>;
      expect(JSON.stringify(file)).toContain(id('failed'));
      expect(JSON.stringify(file), 'no name in an export').not.toContain('The night sky');
      // No pipeline is on yet: nothing to press, and why
      await expect(page.getByTestId('job-retry')).toHaveCount(0);
      await expect(page.getByTestId('job-blocked')).toHaveText('Retry and Cancel are off for this pipeline.');
      const link = page.url();
      await page.getByTestId('job-back').click();
      await expect(row('failed').getByTestId('job-open')).toBeFocused();

      // JD-04 one pipeline on
      await expect(page.getByTestId('jobs-retry-all')).toBeDisabled();
      await expect(page.getByTestId('jobs-bulk-why')).toHaveText('Choose a pipeline first.');
      await page.getByTestId('jobs-actions-shorts').check();
      await page.getByTestId('jobs-actions-save').click();
      await expect(page.getByTestId('jobs-action-settings')).toContainText('Saved.');
      await page.goto(link);
      await page.getByTestId('job-retry').click();
      // Its video has no captions, so the Shorts side refuses it
      await expect(page.getByTestId('job-command')).toContainText('The job was not retried', { timeout: 30_000 });
      await expect(page.getByTestId('job-state')).toHaveText('Failed');
      await page.goto(`/operations/jobs?channel=${channel}`);
      await row('working').getByTestId('job-open').click();
      await page.getByTestId('job-cancel').click();
      await expect(page.getByTestId('job-cancel-dialog')).toBeVisible();
      await page.getByTestId('job-cancel-confirm').click();
      await expect(page.getByTestId('job-state')).toHaveText('Cancelled', { timeout: 30_000 });
      const [source] = await stackSql(SEARCH, `SELECT status, error FROM short_suggestion_runs WHERE id = ${q(id('working'))}`);
      expect(source).toEqual({ status: 'failed', error: 'cancelled' });
      await page.getByTestId('job-back').click();
      await pickOption(page.getByTestId('jobs-filter-pipeline'), 'shorts');
      await page.getByTestId('jobs-retry-all').click();
      const dialog = page.getByTestId('jobs-retry-all-dialog');
      await expect(dialog).toContainText('1 failed job in Shorts goes back in the queue.');
      await page.getByTestId('jobs-retry-all-confirm').click();
      await expect(page.getByTestId('jobs-bulk-status')).toHaveText('Shorts: 0 retried, 1 not possible, 0 did not get through.', { timeout: 30_000 });
      const commands = await stackSql<{ action: string; state: string }>(REPORTS, `SELECT action, state FROM job_command WHERE job_id IN (${q(`short_run:${id('failed')}`)}, ${q(`short_run:${id('working')}`)}) ORDER BY created_ms`);
      expect(commands).toEqual([{ action: 'retry', state: 'rejected' }, { action: 'cancel', state: 'done' }, { action: 'retry', state: 'rejected' }]);

      // The earlier page's links keep their meaning
      await page.goto('/jobs?status=failed&kind=video.purge');
      await expect(page).toHaveURL(/\/operations\/jobs\?.*status=failed/);
      await expect(page.getByTestId('jobs-filter-state')).toHaveAttribute('data-value', 'failed');
      await expect(page.getByTestId('jobs-filters')).toContainText('Only:');

      // JD-05 offline: what was read stays, and says so
      await page.goto(`/operations/jobs?channel=${channel}&pipeline=shorts`);
      await expect(page.getByTestId('job-row')).toHaveCount(3);
      await context.setOffline(true);
      await expect(page.getByTestId('jobs-paused')).toBeVisible();
      await expect(page.getByTestId('job-row')).toHaveCount(3);
      await expect(page.getByTestId('jobs-retry-all')).toBeDisabled();
      await context.setOffline(false);
      await expect(page.getByTestId('jobs-paused')).toHaveCount(0, { timeout: 30_000 });
    } finally {
      await context.setOffline(false);
      await change(`
        DELETE FROM caption_jobs WHERE channel_id = ${q(channel)};
        DELETE FROM short_suggestion_runs WHERE channel_id = ${q(channel)};
        DELETE FROM content_ownership WHERE channel_id = ${q(channel)} OR id = ${q(channel)};
        DELETE FROM admin_comment_sigs WHERE video_id IN (${titles.map(([name]) => q(id(`v-${name}`))).join(', ')});
      `);
      await Promise.all([...titles.map(([name]) => stackR2('DELETE', 'videos', id(`v-${name}`))), stackR2('DELETE', 'channels', channel)]);
      // A source row that goes takes its job along
      await expect.poll(async () => (await stackSql<{ n: number }>(REPORTS, `SELECT COUNT(*) AS n FROM job_head WHERE channel_id = ${q(channel)}`))[0].n, { timeout: 30_000 }).toBe(0);
    }
  });

  // Every pipeline at once, for the owner to look at: its own stack only, as it empties the projection first
  const shots = process.env.JOBS_DASHBOARD_REVIEW_SHOTS;
  (shots ? test : test.skip)('review screenshots', async ({ page, context }) => {
    test.setTimeout(900_000);
    const CHANNELS = [['Open Library', 'المكتبة المفتوحة'], ['Horizon', 'الأفق'], ['Learning Circle', 'حلقة التعارف']] as const;
    const TITLES = [
      ['The night sky', 'السماء ليلًا'], ['Gardens of Andalusia', 'حدائق الأندلس'], ['A moment of reflection', 'لحظة تأمل'], ['Arabic narration', 'السرد بالعربية'], ['Water & life', 'الماء والحياة'],
      ['Reading together', 'نقرأ معًا'], ['Weekly gathering', 'اللقاء الأسبوعي'], ['The morning walk', 'جولة الصباح'], ['The olive tree', 'شجرة الزيتون'], ['Ink and paper', 'الحبر والورق'],
    ] as const;
    type Step = [minutesAgo: number, state: string, more?: Record<string, unknown>];
    // id, source, pipeline, kind, title, channel, then what happened to it
    const JOBS: [string, string, string, string, number | null, number | null, ...Step[]][] = [
      ['night', 'caption', 'captions', 'transcribe', 0, 0, [8, 'queued'], [7.5, 'running', { attempt: 1, phase: 'transcribing' }], [6, 'retrying', { attempt: 1, reason: 'timeout' }], [5.5, 'running', { attempt: 2, phase: 'transcribing' }], [4, 'retrying', { attempt: 2, reason: 'unavailable' }], [3, 'running', { attempt: 3, phase: 'transcribing' }], [0.4, 'failed', { attempt: 3, reason: 'timeout', costMicros: 42_000 }]],
      ['andalusia', 'transcode', 'media', 'transcode', 1, 2, [3, 'queued'], [2, 'running', { attempt: 1, progress: 68 }]],
      ['moment', 'short_extract', 'shorts', 'short-extract', 2, 1, [2, 'queued'], [0.6, 'running', { attempt: 1, phase: 'rendering', progress: 43 }]],
      ['narration', 'dub_track', 'dub', 'audio-track', 3, 0, [1, 'queued']],
      ['water', 'transcode', 'media', 'transcode', 4, 1, [4, 'queued']],
      ['reading', 'caption', 'captions', 'translate', 5, 2, [30, 'waiting', { reason: 'budget' }]],
      ['gathering', 'publish', 'publish', 'scheduled-publish', 6, 0, [1.5, 'queued'], [1.2, 'running', { attempt: 1 }], [1.1, 'succeeded', { attempt: 1 }]],
      ['walk', 'caption', 'captions', 'translate', 7, 2, [9, 'queued'], [2.4, 'running', { attempt: 1, phase: 'translating', progress: 25 }]],
      ['olive', 'short_extract', 'shorts', 'short-extract', 8, 1, [6, 'queued']],
      ['ink', 'pull', 'imports', 'url-pull', 9, 1, [20, 'queued'], [19, 'running', { attempt: 1 }], [14, 'failed', { attempt: 3, reason: 'not_found' }]],
      ['takeout', 'youtube', 'imports', 'youtube-import', null, 2, [50, 'running', { phase: 'importing', progress: 31 }]],
      ['clip', 'short_run', 'shorts', 'short-suggest', 5, 0, [40, 'running', { attempt: 1 }], [38, 'failed', { attempt: 3, reason: 'ai_failed' }]],
      ['dead', 'dlq', 'media', 'dead-letter', null, null, [65, 'dlq', { reason: 'gave_up' }]],
      ['social', 'social_post', 'social', 'social-post', 1, 2, [26, 'queued'], [25, 'retrying', { attempt: 2, reason: 'rate_limited' }]],
      ['scan', 'admin', 'duplicates', 'duplicates.scan', null, 0, [12, 'queued'], [11, 'running', { attempt: 1, progress: 80 }]],
      ['review', 'review', 'review', 'review-scan', 4, 1, [17, 'running', { attempt: 1 }], [16, 'succeeded', { attempt: 1 }]],
      ['mail', 'newsletter_mail', 'mail', 'newsletter-mail', null, null, [90, 'failed', { reason: 'refused' }]],
      ['notes', 'release_note', 'notes', 'release-index', null, null, [70, 'running', { attempt: 1 }], [69, 'succeeded', { attempt: 1 }]],
      ['apps', 'app_index', 'apps', 'app-index', null, null, [33, 'running', { attempt: 1 }], [33, 'succeeded', { attempt: 1 }]],
      ['cost', 'cost', 'cost', 'cost-collect', null, null, [22, 'running', { attempt: 1 }], [21, 'succeeded', { attempt: 1 }]],
      ['probe', 'probe', 'checks', 'probe', null, null, [2.2, 'succeeded', { attempt: 1 }]],
      ['holds', 'admin', 'admin', 'user.sync-holds', null, null, [13, 'queued']],
      ['repair', 'index_repair', 'events', 'index-repair', 7, 2, [18, 'queued'], [15, 'retrying', { attempt: 1, reason: 'storage' }]],
    ];
    const DONE: Record<string, number> = { media: 34, captions: 22, shorts: 14, dub: 4, imports: 3, publish: 6, review: 19, mail: 41, social: 9, cost: 5, checks: 48, admin: 7, events: 12 };
    const SPEND: Record<string, number> = { media: 2_840_000, captions: 1_180_000, shorts: 630_000, dub: 270_000, review: 160_000, social: 120_000, mail: 40_000 };
    const sizes = { desktop: { width: 1440, height: 960 }, phone: { width: 390, height: 844 } } as const;
    const names = async (ar: 0 | 1) => {
      await stackSql(SEARCH, "DELETE FROM content_ownership WHERE id LIKE 'shot-%'");
      for (const [i, c] of CHANNELS.entries()) await stackSql(SEARCH, insert('content_ownership', { kind: 'channel', id: `shot-ch-${i}`, admin_title: c[ar] }));
      for (const [i, title] of TITLES.entries()) await stackSql(SEARCH, insert('content_ownership', { kind: 'video', id: `shot-v-${i}`, admin_title: title[ar] }));
    };
    const frame = async (name: string, device: keyof typeof sizes, whole = true) => {
      // Owner frames carry no environment badge (the stack boots with LOCAL_STACK_NEXTJS_ENV=production)
      await expect(page.locator('.aun-env')).toHaveCount(0);
      const size = sizes[device];
      // The whole page at once: grow the viewport to the page (a fullPage capture draws the fixed shell mid-page)
      if (whole) await page.setViewportSize({ width: size.width, height: Math.max(size.height, await page.evaluate(() => document.documentElement.scrollHeight)) });
      await page.screenshot({ path: join(shots!, `${name}.png`), animations: 'disabled' });
      await page.setViewportSize(size);
    };
    const look = async (locale: 'en' | 'ar', device: keyof typeof sizes, theme: 'dark' | 'light' = 'dark') => {
      await page.setViewportSize(sizes[device]);
      await setPreferences(page, { locale, theme });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    };
    const STATES = [['en', 'desktop'], ['ar', 'phone']] as const;
    const settled = async () => {
      await expect(page.getByTestId('jobs-dashboard')).toHaveAttribute('data-live', 'true', { timeout: 30_000 });
    };
    try {
      await mkdir(shots!, { recursive: true });
      await switches(SWITCHES);
      await stackSql(REPORTS, `${insert('site_settings', { key: ACTIONS_KEY, value: JSON.stringify({ pipelines: ['captions', 'shorts'] }), updated_by: 'e2e', updated_at: new Date().toISOString() })} ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
      for (const table of ['job_head', 'job_hour', 'job_spend']) await stackSql(REPORTS, `DELETE FROM ${table}`);
      // What the five-minute tick does: without it a fresh stack has read none of its sources yet
      for (const db of ['search', 'reports', 'costs', 'status']) await send({ v: 1, type: 'poke', db });
      await opened(page, '/operations/jobs', true);
      for (const [locale, device] of STATES) {
        await look(locale, device);
        await page.goto('/operations/jobs');
        await expect(page.getByTestId('jobs-empty')).toBeVisible();
        await settled();
        await frame(`state-empty-${locale}-${device}-dark`, device);
      }

      const now = Date.now();
      for (const [name, src, pipeline, kind, title, channel, ...steps] of JOBS) {
        const first = now - steps[0][0] * 60_000;
        for (const [minutes, state, more] of steps) {
          const at = Math.round(now - minutes * 60_000);
          const job = { id: `${src}:shot-${name}`, src, pipeline, kind, item: title === null ? null : { kind: 'video', id: `shot-v-${title}` }, channelId: channel === null ? null : `shot-ch-${channel}`, state, maxAttempts: 3, createdAt: first, updatedAt: at, ref: src === 'caption' ? { jobId: `shot-${name}` } : src === 'short_run' ? { runId: `shot-${name}` } : undefined, ...more };
          await send({ v: 1, type: 'event', event: { eid: crypto.randomUUID(), at, seq: 0, job } });
        }
      }
      await expect.poll(async () => (await stackSql<{ n: number }>(REPORTS, "SELECT COUNT(*) AS n FROM job_head WHERE id LIKE '%:shot-%'"))[0].n, { timeout: 30_000 }).toBe(JOBS.length);
      // A day of finished work, in the hourly counts the triggers keep
      const hour = Math.floor(now / 3_600_000);
      for (const [i, [pipeline, done]] of Object.entries(DONE).entries()) {
        for (let h = 1; h < 24; h++) {
          const ok = Math.round(done * (0.7 + 0.5 * Math.sin((h + i) / 3)));
          await stackSql(REPORTS, `${insert('job_hour', { scope: 'admin', hour: hour - h, pipeline, done: Math.max(ok, 0), failed: (h * 7 + i) % 11 === 0 ? 1 + (h % 3) : 0 })} ON CONFLICT DO UPDATE SET done = done + excluded.done, failed = failed + excluded.failed`);
        }
      }
      for (const [pipeline, micros] of Object.entries(SPEND)) await stackSql(REPORTS, `${insert('job_spend', { scope: 'admin', quarter: Math.floor(now / 900_000), pipeline, micros })} ON CONFLICT DO UPDATE SET micros = excluded.micros`);

      const failed = `/operations/jobs?job=${encodeURIComponent('caption:shot-night')}`;
      for (const locale of ['en', 'ar'] as const) {
        await names(locale === 'ar' ? 1 : 0);
        for (const device of ['desktop', 'phone'] as const) {
          await look(locale, device);
          await page.goto('/operations/jobs');
          await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
          await expect(page.getByTestId('job-row')).toHaveCount(JOBS.length);
          await settled();
          await frame(`jobs-${locale}-${device}-dark`, device);
          await page.getByTestId('jobs-pipelines-all').click();
          await expect(page.locator('[data-testid^="jobs-pipeline-"]')).toHaveCount(16);
          // Tall enough that the bars of the shell stay off the table
          await page.setViewportSize({ width: sizes[device].width, height: await page.evaluate(() => document.documentElement.scrollHeight) });
          await page.getByTestId('jobs-pipelines').screenshot({ path: join(shots!, `pipelines-${locale}-${device}-dark.png`), animations: 'disabled' });
          await page.setViewportSize(sizes[device]);
          await page.goto('/operations/jobs?pipeline=captions');
          await settled();
          await page.getByTestId('jobs-retry-all').click();
          await expect(page.getByTestId('jobs-retry-all-dialog')).toBeVisible();
          await frame(`retry-all-${locale}-${device}-dark`, device, false);
          await page.goto(failed);
          await page.getByTestId('job-previous').locator('summary').click();
          await expect(page.getByTestId('job-old-attempt')).toHaveCount(2);
          await page.getByTestId('job-old-attempt').first().getByRole('button').click();
          await expect(page.getByTestId('job-lines')).toHaveCount(2);
          await settled();
          await frame(`job-${locale}-${device}-dark`, device);
        }
      }
      for (const [locale, device] of STATES) {
        await names(locale === 'ar' ? 1 : 0);
        await look(locale, device);
        await page.route('**/api/jobs/**', () => undefined);
        await page.goto('/operations/jobs');
        await expect(page.getByTestId('jobs-loading')).toBeVisible();
        await frame(`state-loading-${locale}-${device}-dark`, device);
        await page.unrouteAll({ behavior: 'ignoreErrors' });
        await page.route('**/api/jobs/**', (route) => route.fulfill({ status: 503, json: { success: false, code: 'unavailable' } }));
        await page.goto('/operations/jobs');
        await expect(page.getByTestId('jobs-error')).toBeVisible();
        await frame(`state-error-${locale}-${device}-dark`, device);
        await page.unrouteAll({ behavior: 'ignoreErrors' });
        await page.goto('/operations/jobs');
        await settled();
        await context.setOffline(true);
        await expect(page.getByTestId('jobs-paused')).toBeVisible();
        await frame(`state-offline-${locale}-${device}-dark`, device);
        await context.setOffline(false);
      }
      await names(0);
      await look('en', 'desktop', 'light');
      await page.goto('/operations/jobs');
      await expect(page.getByTestId('job-row')).toHaveCount(JOBS.length);
      await settled();
      await frame('jobs-en-desktop-light', 'desktop');
    } finally {
      await context.setOffline(false);
      await stackSql(SEARCH, "DELETE FROM content_ownership WHERE id LIKE 'shot-%'");
      for (const table of ['job_head', 'job_hour', 'job_spend']) await stackSql(REPORTS, `DELETE FROM ${table}`);
    }
  });
});
