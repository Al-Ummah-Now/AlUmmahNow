'use client';

/**
 * Operations › Captions jobs: today's caption budget, the jobs waiting for it by kind and who started
 * them (a person's jobs go first, processor budget-order.ts), the jobs table with who started each,
 * Retry and Cancel, the bulk "Cancel duplicates" and keyset paging. A job's state in words: queued; waiting for budget until the
 * next 00:00 UTC; running (getting the audio, transcribing, translating, writing the draft) with its
 * progress; done; failed with why; cancelled.
 */
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from '@/components/AppLink';
import { AUTO_CAPTIONS_REQUESTER, CAPTION_PERSON_RESERVE_SHARE, formatMoney, formatPercent, type AdminCaptionJob, type AdminCaptionJobFilter, type CaptionJobStatus } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, formatStat, type MessageKey } from '@/i18n/translate';
import { CompactCount, Money } from '@/components/ExactNumber';
import { linkClass } from '@/components/ui';
import { LocalTime } from '@/components/LocalTime';
import { stackTable } from '@/components/stack-table';
import { fillNodes } from '@/components/audit/fill';
import { cancelCaptionJob, cancelDuplicateCaptionJobs, retryCaptionJob, type CaptionJobsView } from '@/lib/api/caption-jobs';
import { languageName } from '@/app/(protected)/errors/ui';
import { ActionFeedback, ConfirmDialog, useContentAction } from './actions';
import { Chip, smallButtonClass, thClass, tdClass, wideOnly, tableWrapClass, type ChipTone } from './parts';
import { HelpCard } from '@/components/help/HelpCard';
import { SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { settingHref } from '@/components/settings/anchor';
import type { HelpId } from '@/lib/help/ids';

/** How often the table re-reads while a job runs. */
const REFRESH_MS = 15_000;
/** Automatic and imported jobs stop below this share of the cap (processor CAPTION_PERSON_RESERVE_SHARE = 0.2) */
const LIMITED_SHARE = 1 - CAPTION_PERSON_RESERVE_SHARE;
const RUNNING: readonly CaptionJobStatus[] = ['extracting', 'transcribing', 'translating', 'postprocessing'];
const ACTIVE: readonly CaptionJobStatus[] = ['queued', 'waiting_budget', ...RUNNING];

type Shown = 'queued' | 'waiting_budget' | 'running' | 'ready' | 'failed' | 'cancelled';
const shownStatus = (s: CaptionJobStatus): Shown => (RUNNING.includes(s) ? 'running' : (s as Shown));
const TONE: Record<Shown, ChipTone> = { queued: 'neutral', waiting_budget: 'warn', running: 'info', ready: 'good', failed: 'bad', cancelled: 'neutral' };

/** Cents for the budget; a job's spend is often a fraction of a cent, so it shows four places. */
const money = (locale: string, usd: number, places = 2) => formatMoney(locale as 'en', usd, 'USD', { minimumFractionDigits: places, maximumFractionDigits: places });

function Tile({ help, label, children, note, testId }: { help: HelpId; label: string; children: React.ReactNode; note?: React.ReactNode; testId: string }) {
  return (
    <HelpCard as="div" help={help} className="min-w-0 rounded-lg border border-border bg-surface p-4" data-testid={testId}>
      <p className="text-sm text-fg-muted">{label}</p>
      <div className="mt-1 text-lg font-semibold text-fg tabular-nums [overflow-wrap:anywhere]">{children}</div>
      {note && <p className="mt-1 text-xs text-fg-subtle">{note}</p>}
    </HelpCard>
  );
}

/** The header: today's spend against the daily cap, the reset, jobs waiting for it, and duplicates. */
export function CaptionJobsSummary({ view, canManage }: { view: CaptionJobsView; canManage: boolean }) {
  const { t, locale } = useLanguage();
  const action = useContentAction();
  const [asking, setAsking] = useState(false);
  // Captions & translation › Budget may drop the daily limit: then the cap is the month's and it resets on the 1st
  const monthOnly = view.dailyShare === null;
  const over = view.spentTodayUsd !== null && view.spentTodayUsd >= view.dailyCapUsd && view.dailyCapUsd > 0;
  const cancelDuplicates = async () => {
    setAsking(false);
    await action.run('caption-duplicates', async () => {
      const result = await cancelDuplicateCaptionJobs();
      if (result.ok) {
        const { cancelled, remaining } = result.data;
        action.setMessage(
          remaining > 0
            ? t('captionJobs.cancelledDuplicatesMore', { count: formatStat(cancelled, locale), remaining: formatStat(remaining, locale) })
            : t('captionJobs.cancelledDuplicates', { count: formatStat(cancelled, locale) }),
        );
      }
      return result;
    });
  };
  return (
    <section id={settingAnchorId('operations-caption-jobs')} aria-label={t('captionJobs.summaryLabel')} className={`mb-6 ${SETTING_SECTION_CLASS}`} data-testid="caption-jobs-summary">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Tile help="operations.caption-spend" label={t('captionJobs.spentToday')} testId="caption-jobs-spent">
          {view.spentTodayUsd === null ? (
            <span className="text-fg-muted">{t('captionJobs.spendUnknown')}</span>
          ) : (
            <span className={over ? 'text-warning-fg' : undefined}>
              {fillNodes(t('captionJobs.spentOfCap'), { spent: <Money value={view.spentTodayUsd} />, cap: <Money value={view.dailyCapUsd} /> })}
            </span>
          )}
        </Tile>
        <Tile
          help="operations.caption-cap"
          label={t(monthOnly ? 'captionJobs.monthlyCap' : 'captionJobs.dailyCap')}
          note={monthOnly ? t('captionJobs.monthlyCapHelp') : t('captionJobs.dailyCapHelp', { monthly: money(locale, view.monthlyBudgetUsd), days: formatNumber(view.dailyShare ?? 30, locale) })}
          testId="caption-jobs-cap"
        >
          <Money value={view.dailyCapUsd} />
        </Tile>
        <Tile help="operations.caption-reset" label={t('captionJobs.resets')} note={t(monthOnly ? 'captionJobs.resetsMonthHelp' : 'captionJobs.resetsHelp')} testId="caption-jobs-reset">
          <LocalTime value={view.resetsAt} withTime />
        </Tile>
        <Tile help="operations.caption-waiting" label={t('captionJobs.waiting')} testId="caption-jobs-waiting">
          <CompactCount value={view.counts.waiting_budget ?? 0} />
        </Tile>
      </div>
      <WaitingByKind view={view} />
      {view.duplicates > 0 && (
        <HelpCard as="div" help="operations.caption-duplicates" className="mt-3 flex flex-col gap-2 rounded-lg border border-border bg-surface-2 p-3 sm:flex-row sm:items-center sm:justify-between" data-testid="caption-jobs-duplicates">
          <p className="text-sm text-fg">
            <span className="font-medium">{t('captionJobs.duplicates')}: </span>
            <CompactCount value={view.duplicates} className="tabular-nums" testId="caption-jobs-duplicates-count" />
            <span className="block text-xs text-fg-muted">{t('captionJobs.duplicatesHelp')}</span>
          </p>
          {/* On a wide screen the button is at the card's top end: sm:me-6 keeps it clear of the "!" */}
          {canManage && (
            <button type="button" className={`${smallButtonClass} self-start whitespace-nowrap sm:self-auto sm:me-6`} disabled={!!action.busy} onClick={() => setAsking(true)} data-testid="caption-jobs-cancel-duplicates">
              {action.busy === 'caption-duplicates' ? t('content.working') : t('captionJobs.cancelDuplicates')}
            </button>
          )}
        </HelpCard>
      )}
      <div className="mt-3">
        <ActionFeedback error={action.error} message={action.message} />
      </div>
      <ConfirmDialog
        open={asking}
        onCancel={() => setAsking(false)}
        onConfirm={() => void cancelDuplicates()}
        title={t('captionJobs.cancelDuplicatesTitle')}
        body={t('captionJobs.cancelDuplicatesBody')}
        confirmLabel={t('captionJobs.cancelDuplicatesConfirm')}
        cancelLabel={t('captionJobs.keepJobs')}
        danger
        testId="caption-jobs-cancel-duplicates"
      />
    </section>
  );
}

/** The waiting jobs by kind and level (who started them, alone or in a bulk run), the order they go in, and the budget's settings. */
function WaitingByKind({ view }: { view: CaptionJobsView }) {
  const { t, locale } = useLanguage();
  const groups = view.waitingByKind ?? [];
  return (
    <HelpCard as="div" help="operations.caption-waiting-split" className="mt-3 rounded-lg border border-border bg-surface p-4" data-testid="caption-jobs-waiting-split">
      <p className="text-sm font-medium text-fg">{t('captionJobs.waitingSplit')}</p>
      {groups.length > 0 && (
        <ul className="mt-2 space-y-1 text-sm text-fg">
          {groups.map((g) => (
            <li key={`${g.kind}-${g.origin}`} className="flex min-w-0 items-baseline justify-between gap-3" data-testid="caption-jobs-waiting-group" data-kind={g.kind} data-origin={g.origin}>
              <span className="min-w-0 [overflow-wrap:anywhere]">{t('captionJobs.waitingGroup', { kind: t(`captionJobs.kinds.${g.kind}`), origin: t(`captionJobs.origins.${g.origin}`) })}</span>
              <CompactCount value={g.count} className="tabular-nums font-semibold" />
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-xs text-fg-muted [text-wrap:pretty]">{t('captionJobs.priorityNote', { share: formatPercent(locale as 'en', LIMITED_SHARE) })}</p>
      <Link href={settingHref('caption-budget')} className={`${linkClass} mt-2 inline-block text-sm`} data-testid="caption-jobs-budget-settings">
        {t('captionJobs.budgetSettings')}
      </Link>
    </HelpCard>
  );
}

/** Who started a job: the person (a link to their account), the importing admin, or the automatic captions. */
function StartedBy({ job, names }: { job: AdminCaptionJob; names: Record<string, string> }) {
  const { t } = useLanguage();
  if (job.origin === 'auto' || job.requestedBy === AUTO_CAPTIONS_REQUESTER) {
    return <span className="block text-xs text-fg-muted" data-testid="caption-job-started-by" data-origin="auto">{t('captionJobs.startedAuto')}</span>;
  }
  const who = (
    <Link key="who" href={`/users/${encodeURIComponent(job.requestedBy)}`} className={linkClass} dir="auto" title={job.requestedBy}>
      {names[job.requestedBy] ?? t('auditLog.unknownUser')}
    </Link>
  );
  return (
    <span className="block text-xs text-fg-muted [overflow-wrap:anywhere]" data-testid="caption-job-started-by" data-origin={job.origin ?? 'person'}>
      {fillNodes(t(job.origin === 'import' ? 'captionJobs.importedBy' : job.origin === 'bulk' ? 'captionJobs.startedBulkBy' : 'captionJobs.startedBy'), { who })}
    </span>
  );
}

function StatusCell({ job, resetsAt }: { job: AdminCaptionJob; resetsAt: string }) {
  const { t } = useLanguage();
  const shown = shownStatus(job.status);
  return (
    <div className="flex flex-col items-start gap-1">
      <Chip tone={TONE[shown]} testId="caption-job-status" help="operations.caption-status">
        {shown === 'running' && <span aria-hidden="true" className="me-1 inline-block h-2 w-2 rounded-full bg-current animate-pulse" />}
        {t(`captionJobs.statuses.${shown}`)}
      </Chip>
      {job.status === 'waiting_budget' && (
        <span className="text-xs text-fg-muted" data-testid="caption-job-waiting-until">
          {fillNodes(t('captionJobs.waitingUntil'), { when: <LocalTime value={resetsAt} withTime /> })}
        </span>
      )}
      {RUNNING.includes(job.status) && (
        <span className="text-xs text-fg-muted" data-testid="caption-job-step">
          {t(`captionJobs.steps.${job.status as 'extracting'}`)}
          {job.progress && <> · <span className="tabular-nums">{fillNodes(t('captionJobs.progress'), { done: <CompactCount value={job.progress.done} />, total: <CompactCount value={job.progress.total} /> })}</span></>}
        </span>
      )}
      {job.status === 'failed' && job.error && (
        <span className="text-xs text-danger-fg [text-wrap:balance]" data-testid="caption-job-error">
          {t(`imports.captionErrors.${job.error}` as MessageKey)}
        </span>
      )}
    </div>
  );
}

function JobRow({ job, names, resetsAt, canManage, action, onCancelAsk }: { job: AdminCaptionJob; names: Record<string, string>; resetsAt: string; canManage: boolean; action: ReturnType<typeof useContentAction>; onCancelAsk: (job: AdminCaptionJob) => void }) {
  const { t, locale } = useLanguage();
  const id = job.videoId.length > 20 ? `${job.videoId.slice(0, 20)}…` : job.videoId;
  return (
    <tr {...stackTable.row} className="border-b border-border last:border-0" data-testid="caption-job-row" data-job-id={job.id} data-job-status={job.status}>
      <td {...stackTable.cell(t('captionJobs.colVideo'))} className={`${tdClass} text-sm min-w-0 md:max-w-xs`}>
        {job.videoTitle && <span dir="auto" className="block font-medium text-fg [overflow-wrap:anywhere] line-clamp-2 text-start">{job.videoTitle}</span>}
        <Link href={`/videos/${encodeURIComponent(job.videoId)}`} className={`${linkClass} text-xs`} data-testid="caption-job-video">
          <span className="font-mono" dir="ltr">{id}</span>
        </Link>
      </td>
      <td {...stackTable.cell(t('captionJobs.colJob'))} className={`${tdClass} text-sm`}>
        <span className="block font-medium text-fg">
          {t(`captionJobs.kinds.${job.kind}`)} · {languageName(job.language, locale)}
        </span>
        {job.kind === 'translate' && job.sourceLanguage && <span className="block text-xs text-fg-muted">{t('captionJobs.fromLanguage', { language: languageName(job.sourceLanguage, locale) })}</span>}
        <StartedBy job={job} names={names} />
        <span className="block text-xs text-fg-subtle font-mono [overflow-wrap:anywhere]" dir="ltr">
          {job.provider} · {job.model}
        </span>
      </td>
      <td {...stackTable.cell(t('captionJobs.colStatus'))} className={`${tdClass} text-sm`}>
        <StatusCell job={job} resetsAt={resetsAt} />
        {/* A phone has no times column: when it last changed, under the state */}
        <span className="md:hidden mt-1 block text-xs text-fg-muted" data-testid="caption-job-updated-narrow">
          {fillNodes(t('captionJobs.updated'), { when: <LocalTime value={job.updatedAt} withTime /> })}
        </span>
      </td>
      <td {...stackTable.cell(t('captionJobs.colAttempts'))} className={`${tdClass} text-sm tabular-nums`}>
        {formatNumber(job.attempts ?? 1, locale)}
      </td>
      <td {...stackTable.cell(t('captionJobs.colCost'))} className={`${tdClass} text-sm tabular-nums whitespace-nowrap`} data-testid="caption-job-cost">
        <Money value={job.costUsd ?? 0} />
      </td>
      <td {...stackTable.cell(t('captionJobs.colTimes'))} className={`${tdClass} ${wideOnly} text-xs text-fg-muted whitespace-nowrap`}>
        <span className="block">{fillNodes(t('captionJobs.created'), { when: <LocalTime value={job.createdAt} withTime /> })}</span>
        <span className="block">{fillNodes(t('captionJobs.updated'), { when: <LocalTime value={job.updatedAt} withTime /> })}</span>
      </td>
      <td {...stackTable.cell(t('content.actions'))} className={`${tdClass} text-sm empty:hidden`}>
        {canManage && job.status === 'failed' && (
          <button type="button" className={`${smallButtonClass} whitespace-nowrap`} disabled={!!action.busy} onClick={() => action.run(`retry:${job.id}`, () => retryCaptionJob(job.id), { success: t('captionJobs.retried') })} data-testid="caption-job-retry">
            {action.busy === `retry:${job.id}` ? t('content.working') : t('captionJobs.retry')}
          </button>
        )}
        {canManage && ACTIVE.includes(job.status) && (
          <button type="button" className={`${smallButtonClass} whitespace-nowrap`} disabled={!!action.busy} onClick={() => onCancelAsk(job)} data-testid="caption-job-cancel">
            {action.busy === `cancel:${job.id}` ? t('content.working') : t('captionJobs.cancel')}
          </button>
        )}
      </td>
    </tr>
  );
}

export function CaptionJobsTable({ jobs, names = {}, resetsAt, canManage }: { jobs: AdminCaptionJob[]; names?: Record<string, string>; resetsAt: string; canManage: boolean }) {
  const { t } = useLanguage();
  const action = useContentAction();
  const [target, setTarget] = useState<AdminCaptionJob | null>(null);
  const router = useRouter();
  // Running jobs move on (caption jobs send no live updates): re-read the page now and then while one shows
  const moving = jobs.some((j) => RUNNING.includes(j.status) || j.status === 'queued');
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => router.refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [moving, router]);
  return (
    <div>
      <ActionFeedback error={action.error} message={action.message} />
      <div className={tableWrapClass}>
        <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="caption-jobs-table">
          <caption className="sr-only">{t('captionJobs.tableCaption')}</caption>
          <thead {...stackTable.rowgroup} className="border-b border-border">
            <tr {...stackTable.row}>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('captionJobs.colVideo')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('captionJobs.colJob')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('captionJobs.colStatus')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('captionJobs.colAttempts')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('captionJobs.colCost')}</th>
              <th {...stackTable.columnheader} className={`${thClass} ${wideOnly}`} scope="col">{t('captionJobs.colTimes')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col"><span className="sr-only">{t('content.actions')}</span></th>
            </tr>
          </thead>
          <tbody {...stackTable.rowgroup}>
            {jobs.map((job) => (
              <JobRow key={job.id} job={job} names={names} resetsAt={resetsAt} canManage={canManage} action={action} onCancelAsk={setTarget} />
            ))}
          </tbody>
        </table>
      </div>
      <ConfirmDialog
        open={!!target}
        onCancel={() => setTarget(null)}
        onConfirm={() => {
          const job = target;
          setTarget(null);
          if (job) void action.run(`cancel:${job.id}`, () => cancelCaptionJob(job.id), { success: t('captionJobs.cancelled') });
        }}
        title={t('captionJobs.cancelTitle')}
        body={t('captionJobs.cancelBody')}
        confirmLabel={t('captionJobs.cancel')}
        cancelLabel={t('captionJobs.keepJob')}
        danger
        testId="caption-job-cancel"
      />
    </div>
  );
}

/** Keyset paging: the next page, and back to the first. */
export function CaptionJobsPager({ filter, cursor, nextCursor }: { filter: AdminCaptionJobFilter; cursor: string | null; nextCursor: string | null }) {
  const { t } = useLanguage();
  if (!cursor && !nextCursor) return null;
  return (
    <nav aria-label={t('captionJobs.pagination')} className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm" data-testid="caption-jobs-pager">
      {cursor ? (
        <Link href={`/operations/caption-jobs?filter=${filter}`} className={linkClass} data-testid="caption-jobs-first">
          {t('captionJobs.firstPage')}
        </Link>
      ) : (
        <span />
      )}
      {nextCursor && (
        <Link href={`/operations/caption-jobs?${new URLSearchParams({ filter, cursor: nextCursor }).toString()}`} className={linkClass} data-testid="caption-jobs-next">
          {t('captionJobs.nextPage')}
        </Link>
      )}
    </nav>
  );
}
