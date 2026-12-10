'use client';

/**
 * The collector's manual triggers and their live progress (owner 2026-12-09: "there should always be manual
 * triggers", "and progress tracking"): Run now for every collector job, Read again now on a No access notice, and
 * one line per run that says what it is doing (queued, reading Dec 1 – 4: 2 of 4 days done, done, failed and why).
 *
 * One store for the whole page: CostJobsSync (in the Costs frame) seeds it from the dashboard, asks admin-api for the
 * runs every JOBS_POLL_MS while one is queued or running, and refreshes the page's figures when one finishes. Every
 * button and line reads the same store, so a run started on one card shows on all of them. No browser prompts: a
 * second press while a run is under way is refused by the disabled button and, if it gets through, by admin-api,
 * which hands back the run already under way.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { COST_JOB_KINDS, isCostJobLive, REREAD_CREDENTIALS, type CostAccessCredential, type CostJobKind, type CostJobProgress } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { getCostJobs, readCostDaysAgain, runCostJob } from '@/lib/api/costs';
import { logger } from '@/lib/logger-client';
import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { HelpTip } from '@/components/help/HelpTip';
import { smallButtonClass } from '@/components/content/parts';
import { opsFormats } from '../operations/model';
import { latestRunOf, mergeRuns, runLine, runsForCredential, type RunTone } from './jobs-model';
import { startPolling } from './jobs-poller';
import { FeedbackLine, useCostAction } from './useCostAction';

// ---------------------------------------------------------------------------------------------
// The page's runs
// ---------------------------------------------------------------------------------------------

let runs: CostJobProgress[] = [];
let seeded = false;
const listeners = new Set<() => void>();

function setRuns(next: CostJobProgress[]) {
  runs = next;
  for (const l of listeners) l();
}

/** Adds runs a button just started (or the dashboard brought) to the page's runs. */
export function addRuns(more: readonly CostJobProgress[]) {
  seeded = true;
  setRuns(mergeRuns(runs, more));
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The page's runs; `initial` (the dashboard's) until the store is seeded, so the server and the first render agree. */
export function useCostRuns(initial: readonly CostJobProgress[] = []): readonly CostJobProgress[] {
  return useSyncExternalStore(
    subscribe,
    () => (seeded ? runs : (initial as CostJobProgress[])),
    () => initial as CostJobProgress[],
  );
}

/**
 * Seeds the page's runs and keeps them current while one is under way (jobs-poller: paused in a hidden
 * tab, jittered, backs off, stops on 401/403); refreshes the figures when one finishes.
 */
export function CostJobsSync({ jobs }: { jobs: readonly CostJobProgress[] }) {
  const router = useRouter();

  useEffect(() => {
    addRuns(jobs);
  }, [jobs]);

  useEffect(() => {
    const poller = startPolling({
      fetchRuns: async () => {
        const res = await getCostJobs();
        return res.ok ? { ok: true, data: res.data } : { ok: false, status: res.status };
      },
      getRuns: () => runs,
      setRuns: (next) => {
        seeded = true;
        setRuns(next);
      },
      onRunsChange: subscribe,
      refresh: () => router.refresh(),
      hidden: () => document.visibilityState === 'hidden',
      onVisibility: (cb) => {
        document.addEventListener('visibilitychange', cb);
        return () => document.removeEventListener('visibilitychange', cb);
      },
      now: () => Date.now(),
      random: Math.random,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      warn: (what, detail) => logger.warn(what, detail),
    });
    return () => poller.stop();
  }, [router]);
  return null;
}

// ---------------------------------------------------------------------------------------------
// One run's line
// ---------------------------------------------------------------------------------------------

const TONE_CLASS: Record<RunTone, string> = { info: 'text-fg', good: 'text-success-fg', warn: 'text-warning-fg', bad: 'text-danger-fg' };
const TONE_MARK: Record<RunTone, string> = { info: '…', good: '✓', warn: '!', bad: '✕' };

/** What one run is doing, in a polite live region so a screen reader hears it move on. */
export function RunProgressLine({ run, testId, help = true }: { run: CostJobProgress; testId: string; help?: boolean }) {
  const { t, locale } = useLanguage();
  const f = opsFormats(locale);
  const line = runLine(run, t, f, locale);
  // Counts go to t() (the message's plurals and the locale's digits); text (job, range, reason) and the time are nodes
  const nums: Record<string, number> = {};
  const text: Record<string, string> = {};
  for (const [k, v] of Object.entries(line.values)) {
    if (typeof v === 'number') nums[k] = v;
    else text[k] = v;
  }
  const active = isCostJobLive(run, Date.now());
  const share = line.key === 'runningDays' && run.total > 0 ? Math.min(1, run.done / run.total) : null;
  return (
    <div className="min-w-0 text-sm" data-testid={testId} data-status={run.status} data-job={run.job} data-done={run.done} data-total={run.total}>
      <p className={`flex min-w-0 items-start gap-1.5 ${TONE_CLASS[line.tone]}`} aria-live="polite">
        <span aria-hidden="true" className={active ? 'motion-safe:animate-pulse' : undefined}>{TONE_MARK[line.tone]}</span>
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {fillNodes(t(`costs.jobs.status.${line.key}`, nums), { ...text, ...(line.time ? { time: <LocalTime value={line.time} withTime /> } : {}) })}
        </span>
        {help && <HelpTip id="costs.collection.progress" className="shrink-0" context={t(`costs.jobs.names.${run.job}`)} />}
      </p>
      {share !== null && (
        <Tip as="div" help="costs.collector-progress"
          className="block mt-1 h-1.5 overflow-hidden rounded-full bg-surface-2"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={run.total}
          aria-valuenow={run.done}
          aria-label={t(`costs.jobs.names.${run.job}`)}
          detail={`${f.count(run.done)} / ${f.count(run.total)}`}
        >
          <span className="block h-full rounded-full bg-accent transition-[width]" style={{ width: `${Math.max(4, share * 100)}%` }} />
        </Tip>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Read again now (a No access notice, a card's days not read)
// ---------------------------------------------------------------------------------------------

/**
 * "Read again now" for a credential's no-access days with the progress of its runs. Super admins get the button;
 * everyone sees the progress. Only for the credentials whose days a job reads again (the Cloudflare tokens).
 */
export function ReadAgain({ credential, initial, canManage, testId }: { credential: CostAccessCredential; initial: readonly CostJobProgress[]; canManage: boolean; testId: string }) {
  const { t } = useLanguage();
  const all = useCostRuns(initial);
  // The runs that read this credential's days, whoever started them (a press hands those back)
  const mine = runsForCredential(all, credential);
  const busyRun = mine.some((r) => isCostJobLive(r, Date.now()));
  const { run, busy, feedback } = useCostAction(`read-again:${credential}`);
  if (!(REREAD_CREDENTIALS as readonly string[]).includes(credential)) return null;
  return (
    <div className="mt-2 space-y-1.5" data-testid={testId}>
      {canManage && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={`${smallButtonClass} min-h-10`}
            disabled={busy !== null || busyRun}
            aria-busy={busy !== null || busyRun}
            onClick={async () => {
              const out = await run('read', () => readCostDaysAgain(credential), (d) => t(d.reused ? 'costs.jobs.alreadyRunning' : 'costs.jobs.readQueued'));
              if (out) addRuns(out.runs);
            }}
            data-testid={`${testId}-button`}
          >
            {busy ? t('costs.jobs.queueing') : t('costs.jobs.readAgain')}
          </button>
          <HelpTip id="costs.collection.readAgain" />
        </div>
      )}
      {mine.map((r) => (
        <RunProgressLine key={r.id} run={r} testId={`${testId}-run-${r.job}`} />
      ))}
      <FeedbackLine feedback={feedback} testId={`${testId}-feedback`} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Run now (Costs › Connections)
// ---------------------------------------------------------------------------------------------

function RunNowRow({ job, initial, canManage }: { job: CostJobKind; initial: readonly CostJobProgress[]; canManage: boolean }) {
  const { t } = useLanguage();
  const all = useCostRuns(initial);
  const latest = latestRunOf(all, job);
  const busyRun = latest ? isCostJobLive(latest, Date.now()) : false;
  const { run, busy, feedback } = useCostAction(`run-now:${job}`);
  return (
    <li className="cost-tile flex min-w-0 flex-col gap-2 p-3" data-testid={`costs-job-${job}`}>
      <div className="min-w-0">
        <p className="font-medium text-fg">{t(`costs.jobs.names.${job}`)}</p>
        <p className="mt-0.5 text-xs text-fg-muted">{t(`costs.jobs.about.${job}`)}</p>
      </div>
      {latest ? <RunProgressLine run={latest} testId={`costs-job-${job}-run`} /> : <p className="text-xs text-fg-muted">{t('costs.jobs.never')}</p>}
      {canManage && (
        <div className="mt-auto flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={`${smallButtonClass} min-h-10`}
            disabled={busy !== null || busyRun}
            aria-busy={busy !== null || busyRun}
            onClick={async () => {
              const out = await run('run', () => runCostJob(job), (d) => t(d.reused ? 'costs.jobs.alreadyRunning' : 'costs.jobs.queued'));
              if (out) addRuns([out.progress]);
            }}
            data-testid={`costs-job-${job}-run-now`}
          >
            {busy ? t('costs.jobs.queueing') : t('costs.jobs.runNow')}
          </button>
          <HelpTip id="costs.collection.runNow" context={t(`costs.jobs.names.${job}`)} />
        </div>
      )}
      <FeedbackLine feedback={feedback} testId={`costs-job-${job}-feedback`} />
    </li>
  );
}

/** Every collector job with its latest run and Run now (super admins). */
export function CollectorJobs({ initial, canManage }: { initial: readonly CostJobProgress[]; canManage: boolean }) {
  const { t } = useLanguage();
  return (
    <HelpCard as="section" help="costs.collector-jobs" id="collector-jobs" className="cost-panel min-w-0 scroll-mt-24 p-5 sm:p-6" aria-labelledby="costs-jobs-title" data-testid="costs-jobs">
      <h2 id="costs-jobs-title" className="text-lg font-semibold text-fg">{t('costs.jobs.title')}</h2>
      <p className="mb-4 mt-1 max-w-3xl text-sm text-fg-muted">{t('costs.jobs.note')}</p>
      {!canManage && <p className="mb-3 text-sm text-fg-muted">{t('costs.jobs.superAdmin')}</p>}
      <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-4">
        {COST_JOB_KINDS.map((job) => (
          <RunNowRow key={job} job={job} initial={initial} canManage={canManage} />
        ))}
      </ul>
    </HelpCard>
  );
}
