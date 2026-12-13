/**
 * Operations › Shorts jobs (wiki AUN-SHORTS-SUGGEST, AUN-SHORTS-EXTRACT; docs/features/shorts-jobs-admin.md):
 *
 * - SJ-01 the range's numbers: runs, success rate, failures by reason, suggestions turned into Shorts and the
 *   exports made and failed, from seeded runs and exports; the list by kind and state with counts, filtered by
 *   channel, each row with its reason and last log line.
 * - SJ-02 a failed run's page: its facts, the current attempt's log, and the earlier attempt in its panel.
 * - SJ-03 Cancel on a working run asks first, then the run reads Cancelled (and its hours come back); Retry of
 *   a run whose video is gone says so on the page.
 * - With SHORTS_JOBS_REVIEW_SHOTS set: dark screenshots, en and ar, desktop and phone, of the page and a job.
 *
 * Data: rows of one throwaway channel in short_suggestion_runs, short_suggestions, short_extractions,
 * shorts_job_log and (hidden) search_videos for the titles, written straight to the stack's search database
 * and deleted afterwards. The videos have no records, so nothing can be queued. Local stack only.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from './support/fixtures';
import { ADMIN_WEB_URL, LOCAL_STACK, storageStatePath } from './support/env';
import { stackSql } from './support/local-stack';
import { setPreferences } from './support/ui';

const DB = 'al-ummah-now-search';
const local = LOCAL_STACK && /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(ADMIN_WEB_URL);
const sql = (statement: string) => stackSql(DB, statement);
// SQL literal for the seeded values (ids are generated here; titles are fixed strings)
const q = (v: string | number | null) => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${v.replace(/'/g, "''")}'`);

test.describe('Videos admin Shorts jobs', () => {
  test.skip(!local, 'Seeds isolated Shorts job rows on the loopback stack');
  // Every admin reads the page; Retry and Cancel need creators:manage, which the super admin has
  test.use({ storageState: storageStatePath('superadmin'), contextOptions: { reducedMotion: 'reduce' }, timezoneId: 'America/New_York' });

  test('shows the numbers, lists the jobs with their reasons and logs, and cancels a working run', async ({ page }) => {
    test.setTimeout(240_000);
    const key = crypto.randomUUID().slice(0, 8);
    const channel = `e2e-shorts-ch-${key}`;
    const owner = `e2e-shorts-owner-${key}`;
    const id = (name: string) => `e2e-${name}-${key}`;
    const now = Date.now();
    const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const month = new Date(now).toISOString().slice(0, 7);
    const runs = [
      { id: id('ready-a'), video: id('v1'), status: 'ready', error: null, created: 300, took: 95, minutes: 42, made: 6, neurons: 9100, round: 1, attempt: 1, trigger: 'manual' },
      { id: id('ready-b'), video: id('v2'), status: 'ready', error: null, created: 200, took: 140, minutes: 18, made: 4, neurons: 4200, round: 1, attempt: 2, trigger: 'auto' },
      { id: id('failed-ai'), video: id('v3'), status: 'failed', error: 'ai_failed', created: 150, took: 60, minutes: 0, made: null, neurons: 1300, round: 2, attempt: 3, trigger: 'manual' },
      { id: id('failed-cap'), video: id('v4'), status: 'failed', error: 'captions_failed', created: 120, took: 30, minutes: 0, made: null, neurons: 0, round: 1, attempt: 0, trigger: 'manual' },
      { id: id('working'), video: id('v5'), status: 'analyzing', error: null, created: 5, took: 0, minutes: 25, made: null, neurons: 0, round: 1, attempt: 1, trigger: 'manual' },
    ] as const;
    const titles: Record<string, string> = {
      [id('v1')]: 'Patience in hard times',
      [id('v2')]: 'The night of Qadr',
      [id('v3')]: 'Friday khutbah: gratitude',
      [id('v4')]: 'Questions and answers',
      [id('v5')]: 'Seerah, part 12',
    };
    const extracts = [
      { id: id('ex-ready'), video: id('v1'), status: 'ready', error: null, created: 100, took: 48, attempts: 1, target: id('short-1'), suggestion: id('s1') },
      { id: id('ex-failed'), video: id('v2'), status: 'failed', error: 'render_failed', created: 80, took: 20, attempts: 2, target: null, suggestion: null },
      { id: id('ex-working'), video: id('v1'), status: 'rendering', error: null, created: 3, took: 0, attempts: 1, target: null, suggestion: id('s2') },
    ] as const;
    try {
      // Created the runs, their suggestions, the exports and their log lines
      for (const r of runs) {
        const created = ago(r.created);
        const done = r.status === 'ready' || r.status === 'failed' ? new Date(Date.parse(created) + r.took * 1000).toISOString() : null;
        await sql(`INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, trigger, status, error, duration_sec, model, neurons_used, counted_minutes, counted_month,
            created_at, updated_at, completed_at, round, attempt, prompt_version, suggestions_made, transcript_source, transcript_language, caption_job_id)
          VALUES (${q(r.id)}, ${q(channel)}, ${q(owner)}, ${q(r.video)}, ${q(owner)}, ${q(r.trigger)}, ${q(r.status)}, ${q(r.error)}, ${r.minutes * 60 || 1800}, '@cf/google/gemma-3-12b-it',
            ${r.neurons}, ${r.minutes}, ${q(month)}, ${q(created)}, ${q(done ?? created)}, ${q(done)}, ${r.round}, ${r.attempt}, 2, ${r.made === null ? 'NULL' : r.made}, 'draft', 'ar',
            ${r.error === 'captions_failed' ? q(id('caption-job')) : 'NULL'})`);
      }
      await sql(Object.entries(titles).map(([video, title]) => `INSERT INTO search_videos (id, channel_id, visible, payload, created_at) VALUES (${q(video)}, ${q(channel)}, 0, ${q(JSON.stringify({ id: video, title }))}, ${now})`).join(';\n'));
      await sql(['s1', 's2', 's3', 's4'].map((s, i) => `INSERT INTO short_suggestions (id, run_id, channel_id, video_id, start_sec, end_sec, duration_sec, title_en, title_ar, hook_quote, reason, score, status, created_at, updated_at)
        VALUES (${q(id(s))}, ${q(runs[i < 3 ? 0 : 1].id)}, ${q(channel)}, ${q(runs[i < 3 ? 0 : 1].video)}, ${30 + i * 90}, ${85 + i * 90}, 55, 'Patience is light', 'الصبر ضياء', 'hook', 'reason', ${90 - i * 5},
          ${i < 2 ? "'extracted'" : "'new'"}, ${q(ago(250))}, ${q(ago(250))})`).join(';\n'));
      for (const x of extracts) {
        const created = ago(x.created);
        const done = x.status === 'ready' || x.status === 'failed' ? new Date(Date.parse(created) + x.took * 1000).toISOString() : null;
        await sql(`INSERT INTO short_extractions (id, channel_id, source_video_id, target_video_id, created_by, owner_id, start_ms, end_ms, framing, options, suggestion_id, status, progress, error, attempts,
            counted_month, created_at, updated_at, finished_at)
          VALUES (${q(x.id)}, ${q(channel)}, ${q(x.video)}, ${q(x.target)}, ${q(owner)}, ${q(owner)}, 65000, 125000, 'center', '{}', ${q(x.suggestion)}, ${q(x.status)}, ${x.status === 'ready' ? 100 : 40},
            ${q(x.error)}, ${x.attempts}, ${x.status === 'ready' ? q(month) : 'NULL'}, ${q(created)}, ${q(done ?? created)}, ${q(done)})`);
      }
      const log = (kind: string, job: string, round: number, attempt: number | null, minutes: number, event: string, detail: string | null, actor: string | null = null) =>
        `INSERT INTO shorts_job_log (job_kind, job_id, round, attempt, at, event, detail, actor_id) VALUES (${q(kind)}, ${q(job)}, ${round}, ${attempt === null ? 'NULL' : attempt}, ${q(ago(minutes))}, ${q(event)}, ${q(detail)}, ${q(actor)})`;
      await sql([
        log('suggest', runs[0].id, 1, null, 300, 'created', 'manual'),
        log('suggest', runs[0].id, 1, null, 299, 'queued', 'audio_profile'),
        log('suggest', runs[0].id, 1, 1, 299, 'attempt_started', null),
        log('suggest', runs[0].id, 1, 1, 298, 'ready', '6'),
        // The failed run: a first round that failed, an admin Retry, and a second round that failed too
        log('suggest', runs[2].id, 1, null, 150, 'created', 'manual'),
        log('suggest', runs[2].id, 1, 1, 149, 'attempt_started', null),
        log('suggest', runs[2].id, 1, 3, 147, 'failed', 'ai_failed'),
        log('suggest', runs[2].id, 2, null, 140, 'retried', 'admin', 'admin-e2e'),
        log('suggest', runs[2].id, 2, null, 140, 'queued', 'subtitles_only'),
        log('suggest', runs[2].id, 2, 1, 139, 'attempt_started', null),
        log('suggest', runs[2].id, 2, 1, 138, 'retry_scheduled', 'ai_failed'),
        log('suggest', runs[2].id, 2, 3, 136, 'failed', 'ai_failed'),
        log('suggest', runs[3].id, 1, null, 120, 'waiting_captions', id('caption-job')),
        log('suggest', runs[3].id, 1, null, 119, 'failed', 'captions_failed'),
        log('suggest', runs[4].id, 1, 1, 5, 'attempt_started', null),
        log('extract', extracts[1].id, 2, null, 79, 'retried', 'creator'),
        log('extract', extracts[1].id, 2, null, 79, 'queued', null),
        log('extract', extracts[1].id, 2, null, 78, 'failed', 'render_failed'),
        log('extract', extracts[2].id, 1, null, 3, 'queued', null),
      ].join(';\n'));

      const page1 = `/operations/shorts-jobs?range=7d&kind=suggest&state=all&channel=${channel}`;
      await setPreferences(page, { locale: 'en', theme: 'dark' });
      await page.goto(page1);
      // SJ-01 the list of this channel's runs, with counts, reasons and last log lines
      const list = page.getByTestId('shorts-jobs-table');
      await expect(list.getByTestId('shorts-job-row')).toHaveCount(runs.length);
      await expect(list.locator('[data-job-status="failed"]')).toHaveCount(2);
      // The state tabs carry their counts (on a phone the later tabs can sit in the More menu)
      if ((page.viewportSize()?.width ?? 1440) >= 768) await expect(page.getByTestId('shorts-jobs-count-failed')).toHaveText('2');
      const failed = list.locator(`[data-job-id="${runs[2].id}"]`);
      await expect(failed.getByTestId('shorts-job-reason')).toHaveText('The AI step failed');
      // Its last line is that failure: said once, by the reason
      await expect(failed.getByTestId('shorts-log-line')).toHaveCount(0);
      await expect(list.locator(`[data-job-id="${runs[3].id}"]`)).toContainText('Attempt 1, AI not started');
      await expect(failed).toContainText('Friday khutbah: gratitude');
      await expect(list.locator(`[data-job-id="${runs[0].id}"]`).getByTestId('shorts-log-line')).toHaveText('Ready: 6 suggestions');
      // The numbers include every run of the range, these among them
      const metrics = page.getByTestId('shorts-jobs-metrics');
      await expect(metrics.getByTestId('shorts-metric-runs-value')).not.toHaveText('0');
      // What Costs measured, and next to it the runs' own neurons at the list price
      await expect(metrics.getByTestId('shorts-metric-ai-estimate')).toContainText('at the list price');
      await expect(page.getByTestId('shorts-suggest-reasons').locator('[data-reason="ai_failed"]')).toBeVisible();
      await expect(page.getByTestId('shorts-extract-reasons').locator('[data-reason="render_failed"]')).toBeVisible();
      await expect(page.getByTestId('shorts-allowances-suggest').locator(`[data-owner="${owner}"]`)).toBeVisible();
      // The exports tab
      // (by its link: on a phone the tabs can fold into a menu)
      const exportsHref = await page.getByTestId('shorts-jobs-kinds').locator('a[href*="kind=extract"]').first().getAttribute('href');
      expect(exportsHref).toContain(`channel=${channel}`);
      await page.goto(exportsHref!);
      await expect(page.getByTestId('shorts-jobs-table')).toHaveAttribute('data-kind', 'extract');
      await expect(page.getByTestId('shorts-job-row')).toHaveCount(extracts.length);
      await expect(page.locator(`[data-job-id="${extracts[1].id}"]`).getByTestId('shorts-job-reason')).toHaveText('Cutting the Short failed');

      // SJ-02 the failed run's page: the current attempt's log, the first attempt behind its panel
      await page.goto(`/operations/shorts-jobs/runs/${runs[2].id}`);
      await expect(page.getByTestId('shorts-job-round')).toHaveText('Attempt 2, try 3');
      await expect(page.getByTestId('shorts-job-log').getByTestId('shorts-log-line')).toHaveCount(5);
      await expect(page.getByTestId('shorts-job-earlier')).toHaveText('Earlier attempts (3 lines)');
      await page.getByTestId('shorts-job-earlier').click();
      await expect(page.getByTestId('shorts-job-history-lines').getByTestId('shorts-log-line')).toHaveCount(8);
      await page.getByTestId('shorts-job-history-close').click();
      await expect(page.getByTestId('shorts-job-history')).not.toBeVisible();
      // Retry of a run whose video is gone is refused with the reason, on the page
      await page.getByTestId('shorts-job-retry').click();
      await expect(page.getByTestId('content-action-error')).toHaveText('The video was deleted.');

      const directory = process.env.SHORTS_JOBS_REVIEW_SHOTS;
      if (directory) {
        await mkdir(directory, { recursive: true });
        // The whole page at once: grow the viewport to the page (a fullPage capture draws the fixed shell mid-page)
        const whole = async (name: string, size: { width: number; height: number }) => {
          const height = await page.evaluate(() => document.documentElement.scrollHeight);
          await page.setViewportSize({ width: size.width, height: Math.max(size.height, height) });
          await page.screenshot({ path: join(directory, name), animations: 'disabled' });
          await page.setViewportSize(size);
        };
        for (const locale of ['en', 'ar'] as const) {
          for (const device of ['desktop', 'phone'] as const) {
            const size = device === 'phone' ? { width: 390, height: 844 } : { width: 1440, height: 960 };
            await page.setViewportSize(size);
            await setPreferences(page, { locale, theme: 'dark' });
            await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
            await page.goto(page1);
            await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
            await expect(page.getByTestId('shorts-job-row')).toHaveCount(runs.length);
            // Owner frames carry no environment badge (the stack boots with LOCAL_STACK_NEXTJS_ENV=production)
            await expect(page.locator('.aun-env')).toHaveCount(0);
            await whole(`shorts-jobs-${locale}-${device}-dark.png`, size);
            await page.goto(page1.replace('kind=suggest', 'kind=extract'));
            await expect(page.getByTestId('shorts-job-row')).toHaveCount(extracts.length);
            await whole(`shorts-jobs-exports-${locale}-${device}-dark.png`, size);
            await page.goto(`/operations/shorts-jobs/runs/${runs[2].id}`);
            await expect(page.getByTestId('shorts-job-log')).toBeVisible();
            await whole(`shorts-job-run-${locale}-${device}-dark.png`, size);
            await page.getByTestId('shorts-job-earlier').click();
            await expect(page.getByTestId('shorts-job-history-lines')).toBeVisible();
            await page.screenshot({ path: join(directory, `shorts-job-history-${locale}-${device}-dark.png`), animations: 'disabled' });
          }
        }
        await page.setViewportSize({ width: 1440, height: 960 });
        await setPreferences(page, { locale: 'en', theme: 'dark' });
      }

      // SJ-03 Cancel on the working run asks first; then it reads Cancelled and its counted minutes are back
      await page.goto(page1.replace('state=all', 'state=active'));
      const working = page.locator(`[data-job-id="${runs[4].id}"]`);
      await working.getByTestId('shorts-job-cancel').click();
      await expect(page.getByTestId('shorts-job-cancel-dialog')).toBeVisible();
      await page.getByTestId('shorts-job-cancel-confirm').click();
      await expect(page.getByTestId('content-action-message')).toHaveText('The job is cancelled.');
      await page.goto(page1.replace('state=all', 'state=cancelled'));
      await expect(page.locator(`[data-job-id="${runs[4].id}"]`).getByTestId('shorts-job-status')).toHaveText('Cancelled');
      const [row] = await sql(`SELECT status, error, counted_minutes FROM short_suggestion_runs WHERE id = ${q(runs[4].id)}`);
      expect(row).toEqual({ status: 'failed', error: 'cancelled', counted_minutes: 0 });
    } finally {
      const jobIds = [...runs.map((r) => r.id), ...extracts.map((x) => x.id)];
      await sql(`
        DELETE FROM shorts_job_log WHERE job_id IN (${jobIds.map(q).join(', ')});
        DELETE FROM short_suggestions WHERE channel_id = ${q(channel)};
        DELETE FROM short_extractions WHERE channel_id = ${q(channel)};
        DELETE FROM short_suggestion_runs WHERE channel_id = ${q(channel)};
        DELETE FROM search_videos WHERE channel_id = ${q(channel)};
      `);
    }
  });
});

