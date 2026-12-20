/**
 * Platform settings → Retention → Purge now (#1432): the card's pure model, its markup (read as source,
 * so the test needs no API client) and its copy in both languages.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentPermissionsFor, RETENTION_PURGE_FAILURES, RETENTION_PURGE_STEPS, SUPER_ADMIN_ACTION_JOB_KINDS, type RetentionPurgeRun } from '@al-ummah/shared-types';
import { createTranslator } from '../src/i18n/translate';
import {
  anyOpen,
  isOpen,
  progressOf,
  failureOf,
  isNavigation,
  PURGE_JOB_HREF,
  REASON_LABEL,
  PURGE_POLL_MS,
  STATUS_LABEL,
  STATUS_TONE,
  STEP_LABEL,
  stepResults,
  waitingJobId,
  withRun,
} from '../src/app/(protected)/platform-settings/retention-purge-model';
import { JOB_KIND_LABEL } from '../src/lib/admin-jobs';
import { canRetryJob, jobTargetHref } from '../src/components/content/job-helpers';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

const SOURCE = readFileSync(new URL('../src/app/(protected)/platform-settings/RetentionPurges.tsx', import.meta.url), 'utf8');
const SETTING = readFileSync(new URL('../src/app/(protected)/platform-settings/RetentionSetting.tsx', import.meta.url), 'utf8');
const PAGE = readFileSync(new URL('../src/app/(protected)/platform-settings/retention/page.tsx', import.meta.url), 'utf8');

function run(over: Partial<RetentionPurgeRun> = {}): RetentionPurgeRun {
  return {
    id: 'r1',
    purge: 'restorable',
    trigger: 'manual',
    status: 'running',
    stepsDone: 2,
    stepsTotal: RETENTION_PURGE_STEPS.restorable.length,
    step: 'creator-tiers',
    steps: { 'contact-messages': { purged: 3, failed: 0 }, themes: { purged: 0, failed: 0 } },
    error: null,
    actorId: 'admin-1',
    createdAt: '2026-12-09T10:00:00.000Z',
    startedAt: '2026-12-09T10:00:01.000Z',
    updatedAt: '2026-12-09T10:00:02.000Z',
    finishedAt: null,
    ...over,
  };
}

describe('purge now: the model', () => {
  it('reads again every two seconds, only while a run is open', () => {
    assert.equal(PURGE_POLL_MS, 2000);
    assert.equal(isOpen(run({ status: 'queued' })), true);
    assert.equal(isOpen(run({ status: 'running' })), true);
    assert.equal(isOpen(run({ status: 'succeeded' })), false);
    assert.equal(isOpen(run({ status: 'failed' })), false);
    assert.equal(isOpen(null), false);
    assert.equal(anyOpen(null), false);
    assert.equal(anyOpen({ canRun: true, runs: { restorable: run({ status: 'succeeded' }), errors: null } }), false);
    assert.equal(anyOpen({ canRun: true, runs: { restorable: run({ status: 'succeeded' }), errors: run({ purge: 'errors', status: 'queued' }) } }), true);
  });

  it('shows steps done of the total and the step at work, none once finished', () => {
    assert.deepEqual(progressOf(run()), { value: 2, max: 6, current: 'creator-tiers' });
    assert.deepEqual(progressOf(run({ status: 'succeeded', stepsDone: 6, step: null })), { value: 6, max: 6, current: null });
    // Never past the end, whatever the row says
    assert.deepEqual(progressOf(run({ status: 'failed', stepsDone: 9, step: 'content' })), { value: 6, max: 6, current: null });
  });

  it('lists results in run order and marks which steps are done', () => {
    const r = run({
      stepsDone: 5,
      step: 'content',
      steps: { themes: { purged: 1, failed: 0 }, 'contact-messages': { purged: 3, failed: 0 }, content: { purged: 0, failed: 0, jobId: 'job-9' } },
    });
    assert.deepEqual(
      stepResults(r).map((s) => [s.step, s.done]),
      [
        ['contact-messages', true],
        ['themes', true],
        ['content', false],
      ],
    );
  });

  it('links the videos job only while the run waits on it', () => {
    const waiting = run({ stepsDone: 5, step: 'content', steps: { content: { purged: 0, failed: 0, jobId: 'job-9' } } });
    assert.equal(waitingJobId(waiting), 'job-9');
    assert.equal(waitingJobId({ ...waiting, status: 'succeeded' }), null);
    assert.equal(waitingJobId(run()), null);
    assert.equal(PURGE_JOB_HREF, '/operations/jobs?status=all&kind=retention.purge-deleted&targetKind=video&targetId=retention-purge');
  });

  it("puts a start's answer in place before the next read", () => {
    const started = run({ purge: 'errors', status: 'queued', stepsDone: 0, stepsTotal: 3, step: null, steps: {} });
    assert.deepEqual(withRun(null, started), { canRun: false, runs: { restorable: null, errors: started } });
    const before = { canRun: true, runs: { restorable: run({ status: 'succeeded' }), errors: null } };
    const after = withRun(before, started);
    assert.equal(after.canRun, true);
    assert.equal(after.runs.restorable, before.runs.restorable);
    assert.equal(after.runs.errors, started);
  });

  it('gives each status its own tone and every step a label', () => {
    assert.deepEqual(STATUS_TONE, { queued: 'info', running: 'warn', succeeded: 'good', failed: 'bad' });
    for (const steps of Object.values(RETENTION_PURGE_STEPS)) for (const s of steps) assert.ok(STEP_LABEL[s], s);
  });
});

describe('purge now: the card', () => {
  it('has a literal tooltip on each card, the status badge, the progress bar and the button', () => {
    for (const id of ['purgeRestorable', 'purgeErrors', 'purgeStatus', 'purgeProgress', 'purgeNow']) {
      assert.match(SOURCE, new RegExp(`<HelpTip id="platform\\.retention\\.${id}" />`), id);
    }
  });

  it('is an accessible progress bar with its value in words', () => {
    assert.match(SOURCE, /role="progressbar"/);
    for (const attr of ['aria-label', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext']) assert.match(SOURCE, new RegExp(`${attr}=`), attr);
  });

  it('polls only while a run is open, and the button waits while one is', () => {
    assert.match(SOURCE, /if \(!open\) return;\s*const timer = window\.setInterval\(\(\) => void refresh\(\), PURGE_POLL_MS\);/);
    assert.match(SOURCE, /return \(\) => window\.clearInterval\(timer\);/);
    assert.match(SOURCE, /disabled=\{busy \|\| running\}/);
    // Only super admins get the button (canRun comes from the server's ops:manage check)
    assert.match(SOURCE, /\{canRun && \(/);
    // No browser prompts
    assert.doesNotMatch(SOURCE, /window\.(confirm|alert|prompt)\(/);
  });

  it('sits in the Retention card and is loaded with it', () => {
    assert.match(SETTING, /\{purges && <RetentionPurges \{\.\.\.purges\} \/>\}/);
    assert.match(PAGE, /readRetentionPurges\(\)/);
    assert.match(PAGE, /purges=\{\{ initial: purges\?\.ok \? purges\.data : null, canRun: isSuperAdmin\(session\?\.user\.role\), read: readRetentionPurges, start: startRetentionPurge \}\}/);
  });
});

describe('purge now: review fixes', () => {
  it('asks first in an in-app danger dialog, never a browser prompt', () => {
    assert.match(SOURCE, /<ConfirmDialog\s+open\s+danger/);
    assert.match(SOURCE, /onRun=\{\(\) => setConfirming\(purge\)\}/);
    assert.match(SOURCE, /onConfirm=\{\(\) => \{\s*const purge = confirming;\s*setConfirming\(null\);\s*void run\(purge\);/);
    assert.doesNotMatch(SOURCE, /window\.confirm|\bconfirm\(/);
  });

  it('with no first read: says so, reads at once, offers Retry, and still shows the button to super admins', () => {
    assert.match(SOURCE, /useState\(initial === null\)/);
    assert.match(SOURCE, /if \(initial === null\) void refresh\(\);/);
    assert.match(SOURCE, /data-testid="retention-purge-read-retry"/);
    assert.match(SOURCE, /const canRun = view\?\.canRun === true \|\| \(view === null && mayRun\);/);
  });

  it('stops polling once signed out or refused, and tracks busy per purge', () => {
    assert.match(SOURCE, /if \(result\.status === 401 \|\| result\.status === 403\) setStopped\(true\);/);
    assert.match(SOURCE, /const open = anyOpen\(view\) && !stopped;/);
    assert.match(SOURCE, /busy=\{busy\.has\(purge\)\}/);
  });

  it('words every failure code, and shows counts with the reason when a step partly failed', () => {
    for (const code of RETENTION_PURGE_FAILURES) assert.ok(REASON_LABEL[code], code);
    assert.equal(failureOf({ purged: 3, failed: 0 }), null);
    assert.equal(failureOf({ purged: 3, failed: 2 }), 'not_deleted');
    assert.equal(failureOf({ purged: 0, failed: 0, error: 'boom' }), 'step_error');
    assert.equal(failureOf({ purged: 1, failed: 1, code: 'job_stuck', error: 'x' }), 'job_stuck');
    // Counts first, then the localized reason; the raw error only when the server sent it (ops:read)
    assert.match(SOURCE, /stepDone', \{ step: step\(s\), count: result\.purged \}\)\}\s*\{result\.failed > 0 && /);
    assert.match(SOURCE, /result\.error && result\.error !== 'hidden'/);
    const tEn = createTranslator('en');
    const tAr = createTranslator('ar');
    for (const key of Object.values(REASON_LABEL)) {
      assert.notEqual(tEn(key), key);
      assert.notEqual(tAr(key), key);
      assert.doesNotMatch(tAr(key), /[A-Za-z]/, `${key}: no English in the Arabic UI`);
    }
    for (const key of ['confirmTitle', 'confirmBodyRestorable', 'confirmBodyErrors'] as const) {
      assert.notEqual(tEn(`platformSettings.retentionPurge.${key}`), `platformSettings.retentionPurge.${key}`);
      assert.doesNotMatch(tAr(`platformSettings.retentionPurge.${key}`, { purge: 'x' }).replace('x', ''), /[A-Za-z]/);
    }
    assert.match(tEn('platformSettings.retentionPurge.confirmBodyRestorable'), /for good/);
  });

  it('only super admins get Retry and Cancel on the purge job (the same rule admin-api enforces)', () => {
    const admin = contentPermissionsFor(['admin']);
    const superAdmin = contentPermissionsFor(['super_admin']);
    assert.equal(canRetryJob({ kind: 'retention.purge-deleted' }, admin), false);
    assert.equal(canRetryJob({ kind: 'retention.purge-deleted' }, superAdmin), true);
    for (const kind of SUPER_ADMIN_ACTION_JOB_KINDS) assert.equal(canRetryJob({ kind }, admin), false, kind);
  });
});

describe('purge now: second review fixes', () => {
  it("the passkey step-up's redirect is a navigation, not an error: nothing reported, busy kept, no failed read", () => {
    assert.equal(isNavigation(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/passkey-needed?reason=step_up;307;' })), true);
    assert.equal(isNavigation(Object.assign(new Error('x'), { digest: 'NEXT_NOT_FOUND' })), false);
    assert.equal(isNavigation(new Error('boom')), false);
    assert.equal(isNavigation(null), false);
    // run(): returns before reportError and the notice, and keeps the button busy while the page goes
    assert.match(SOURCE, /catch \(e\) \{\s*if \(isNavigation\(e\)\) \{\s*navigating = true;\s*return;\s*\}\s*reportError\(/);
    assert.match(SOURCE, /if \(!navigating\) setBusyFor\(purge, false\);/);
    // refresh(): no failed read and no further reads
    assert.match(SOURCE, /catch \(e\) \{\s*if \(isNavigation\(e\)\) \{\s*navigating = true;\s*return;\s*\}\s*logger\.warn\('\[platform-settings\] Purge runs read failed'/);
    assert.match(SOURCE, /if \(!navigating\) reading\.current = false;/);
  });

  it('a run started after a failed first read keeps the super admin buttons (canRun from the session)', () => {
    const run = { id: 'r', purge: 'errors', status: 'queued', steps: {} } as unknown as RetentionPurgeRun;
    assert.equal(withRun(null, run, true).canRun, true);
    assert.equal(withRun(null, run).canRun, false);
    assert.equal(withRun({ canRun: false, runs: { restorable: null, errors: null } }, run, true).canRun, false, 'a view the server sent wins');
    assert.match(SOURCE, /withRun\(current, result\.data\.run, mayRun\)/);
  });

  it('only those with the button are told to press it', () => {
    assert.match(SOURCE, /t\(canRun \? 'platformSettings\.retentionPurge\.failed' : 'platformSettings\.retentionPurge\.failedNoRun'\)/);
    const tEn = createTranslator('en');
    const tAr = createTranslator('ar');
    assert.doesNotMatch(tEn('platformSettings.retentionPurge.failedNoRun'), /Press Purge now/);
    assert.notEqual(tAr('platformSettings.retentionPurge.failedNoRun'), 'platformSettings.retentionPurge.failedNoRun');
    assert.doesNotMatch(tAr('platformSettings.retentionPurge.failedNoRun'), /[A-Za-z]|«احذف الآن»/);
  });
});

describe('purge now: jobs list', () => {
  it('names the videos job and opens Platform settings › Retention', () => {
    assert.equal(JOB_KIND_LABEL['retention.purge-deleted'], 'adminJobs.kinds.retentionPurgeDeleted');
    assert.match(jobTargetHref({ kind: 'retention.purge-deleted', targetKind: 'video', targetId: 'retention-purge' }), /^\/platform-settings\/retention\?focus=[^#]+#/);
  });
});

describe('purge now: copy', () => {
  it('has every key in both languages, with Arabic digits and plural forms', () => {
    const tEn = createTranslator('en');
    const tAr = createTranslator('ar');
    for (const t of [tEn, tAr]) for (const key of Object.values(STATUS_LABEL).concat(Object.values(STEP_LABEL))) assert.notEqual(t(key), key, key);
    for (const msgs of [en, ar]) {
      const p = msgs.platformSettings.retentionPurge;
      assert.match(p.progress, /\{total, plural,/);
      assert.match(p.stepDone, /\{count, plural, /);
      assert.ok((msgs.adminJobs.kinds as Record<string, string>).retentionPurgeDeleted);
      assert.ok((msgs.auditLog.settings as Record<string, string>).platform_retention_purge);
    }
    assert.equal(tEn('platformSettings.retentionPurge.progress', { done: 2, total: 6 }), '2 of 6 steps done');
    assert.equal(tEn('platformSettings.retentionPurge.stepDone', { step: 'Themes', count: 0 }), 'Themes: 0 deleted');
    assert.equal(tEn('platformSettings.retentionPurge.stepDone', { step: 'Themes', count: 1 }), 'Themes: 1 deleted');
    assert.equal(tAr('platformSettings.retentionPurge.progress', { done: 2, total: 6 }), 'انتهت ٢ من ٦ خطوات');
    assert.equal(tAr('platformSettings.retentionPurge.progress', { done: 1, total: 3 }), 'انتهت ١ من ٣ خطوات');
    assert.equal(tAr('platformSettings.retentionPurge.stepDone', { step: 'المظاهر', count: 12 }), 'المظاهر: حُذف ١٢ عنصرًا');
    assert.equal(tAr('platformSettings.retentionPurge.stepDone', { step: 'المظاهر', count: 0 }), 'المظاهر: لم يُحذف شيء');
    assert.equal(tAr('platformSettings.retentionPurge.stepNotDeleted', { count: 2 }), 'تعذّر حذف عنصرين.');
    // No Latin digits in the Arabic copy
    assert.doesNotMatch(JSON.stringify(ar.platformSettings.retentionPurge), /[0-9]/);
  });
});
