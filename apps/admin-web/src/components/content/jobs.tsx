'use client';

/**
 * Admin jobs in the UI. Heavy actions (deletes, suspend and ban cascades,
 * transfers, moves) run as queued jobs in api-videos; these components show
 * their status on the item ("running", "failed — Retry") and keep the page
 * fresh while a job is still in progress.
 */
import { useAdminLive } from '@/lib/live/useAdminLive';
import Link from '@/components/AppLink';
import { useRouter } from 'next/navigation';
import type { AdminContentPermission, AdminJob } from '@/lib/api/content-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { linkClass } from '@/components/ui';
import { ActionFeedback, useContentAction } from './actions';
import { SectionCard } from './parts';
import { imagesIndexed, isActiveJob, jobTargetHref, jobTargetLabel, picturesChecked, transcriptLines } from './job-helpers';
import { JobStatusChip } from './job-status-chip';
import { TranscriptCounts } from './transcript-counts';
import { JobActionButtons, JobErrorText, JobLog, JobTiming, useJobCancel, useJobLog, type JobRef } from './job-parts';
import { LocalTime } from '@/components/LocalTime';
import { CellTime, CellValue } from '@/components/list/Cell';
import { JOB_KIND_LABEL } from '@/lib/admin-jobs';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { stackTable } from '@/components/stack-table';

/** How often a page with a running job re-reads it while the live socket is down. */
const REFRESH_MS = 3000;

/**
 * While `active` (a job is in progress), re-renders the server page when a job
 * changes (admin:jobs live updates); polls every few seconds only while the
 * socket is down.
 */
export function useRefreshWhile(active: boolean) {
  const router = useRouter();
  useAdminLive(['jobs'], () => router.refresh(), { poll: () => router.refresh(), pollMs: REFRESH_MS, enabled: active, catchUpOnFirstLive: true });
}

/**
 * The item's latest background jobs. `jobs === null` means admin-api could
 * not read them: that is said plainly, never shown as "no jobs".
 */
export function JobsPanel({ jobs, permissions }: { jobs: AdminJob[] | null; permissions: AdminContentPermission[] }) {
  const { t } = useLanguage();
  const action = useContentAction();
  const { error, message } = action;
  const cancel = useJobCancel(action);
  const active = !!jobs?.some(isActiveJob);
  useRefreshWhile(active);

  return (
    <SectionCard title={t('jobs.panelTitle')} id="jobs-panel" testId="jobs-panel" help="content.jobs">
      <ActionFeedback error={error} message={message} />
      {jobs === null ? (
        <p className="text-sm text-warning-fg" data-testid="jobs-unknown">{t('jobs.panelUnknown')}</p>
      ) : jobs.length === 0 ? (
        <p className="text-sm text-fg-muted">{t('jobs.panelEmpty')}</p>
      ) : (
        <ul className="space-y-3" data-active={active ? 'true' : 'false'}>
          {jobs.map((job) => (
            <li key={job.id} className="border border-border rounded p-3 bg-surface-2" data-testid="job-item" data-job-id={job.id} data-job-kind={job.kind} data-job-status={job.status}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-fg [text-wrap:balance]">{t(JOB_KIND_LABEL[job.kind])}</span>
                <JobStatusChip job={job} />
              </div>
              <LocalTime value={job.updatedAt} withTime className="block mt-1 text-xs text-fg-muted" />
              <JobTiming job={job} />
              {job.lastError && job.status !== 'succeeded' && (
                <div className="mt-2">
                  <JobErrorText error={job.lastError} />
                </div>
              )}
              <div className="mt-2 flex flex-wrap items-start justify-between gap-2">
                <JobLog job={job} />
                <JobActionButtons job={job} permissions={permissions} action={action} onCancelAsk={cancel.ask} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {active && <p className="mt-3 text-xs text-fg-subtle">{t('jobs.autoRefresh')}</p>}
      {jobs && jobs.length > 0 && (
        // Every job of this item on the Jobs page (the panel shows the latest few); its Failed view's Retry all keeps to the item
        <Link href={`/operations/jobs?${new URLSearchParams({ status: 'all', ...(jobTargetLabel(jobs[0]).id === null ? { kind: jobs[0].kind } : {}), targetKind: jobs[0].targetKind, targetId: jobs[0].targetId }).toString()}`} className={`${linkClass} mt-3 inline-block text-sm`} data-testid="jobs-panel-all">
          {t('jobs.itemAll')}
        </Link>
      )}
      {cancel.dialog}
    </SectionCard>
  );
}

/** Banner for list pages: failed jobs need an admin. */
export function FailedJobsBanner({ count }: { count: number }) {
  const { t } = useLanguage();
  if (count <= 0) return null;
  return (
    <div role="status" data-testid="failed-jobs-banner" className="mb-6 flex flex-wrap items-center justify-between gap-2 rounded border border-danger-border bg-danger-bg px-4 py-3 text-danger-fg">
      <span>{t('jobs.failedBanner', { count })}</span>
      <Link href="/operations/jobs?status=failed" className={`${linkClass} font-medium`}>
        {t('jobs.viewFailed')}
      </Link>
    </div>
  );
}

const TH = 'text-start px-3 sm:px-4 py-3 text-fg-muted font-medium whitespace-nowrap text-sm';
const TD = 'px-3 sm:px-4 py-3 align-top text-sm';
const WIDE = 'hidden md:table-cell';

/** One job; its log opens in a row of its own under it, across every column. */
function JobRow({ job, permissions, action, onCancelAsk }: { job: AdminJob; permissions: AdminContentPermission[]; action: ReturnType<typeof useContentAction>; onCancelAsk: (job: JobRef) => void }) {
  const { t } = useLanguage();
  const log = useJobLog(job);
  const indexed = imagesIndexed(job);
  const pictures = picturesChecked(job);
  const target = jobTargetLabel(job);
  return (
    <>
      <tr {...stackTable.row} className={log.open ? '' : 'border-b border-border last:border-0'} data-testid="job-row" data-job-id={job.id} data-job-kind={job.kind} data-job-status={job.status}>
        <td {...stackTable.cell(t('jobs.colJob'))} className={TD}>
          <span className="block font-medium text-fg [text-wrap:balance]">{t(JOB_KIND_LABEL[job.kind])}</span>
          <span className="block text-xs text-fg-muted">
            {target.id === null ? (
              <Link href={jobTargetHref(job)} className={linkClass} data-testid="job-target">
                {t(target.label)}
              </Link>
            ) : (
              <>
                {t(target.label)} <CellValue value={target.id} kind="id" href={jobTargetHref(job)} className="aun-cell-inline" testId="job-target" />
              </>
            )}
          </span>
          <span className="block text-xs text-fg-subtle">{fillNodes(t('jobs.by'), { actor: <UserName id={job.actorId} showEmail={false} copy /> })}</span>
          {job.lastError && job.status !== 'succeeded' && (
            <div className="md:hidden mt-1">
              <JobErrorText error={job.lastError} testId="job-error-narrow" />
            </div>
          )}
          <span className="md:hidden block mt-1 text-xs text-fg-muted" data-testid="job-updated-narrow">
            {fillNodes(t('jobs.updatedAt'), { when: <LocalTime value={job.updatedAt} withTime /> })}
          </span>
          <div className="mt-2" data-testid="job-log">
            {log.toggle}
          </div>
        </td>
        <td {...stackTable.cell(t('jobs.colStatus'))} className={`${TD} max-md:pt-0`}>
          <JobStatusChip job={job} />
          <JobTiming job={job} />
          {indexed !== null && <span className="block mt-1 text-xs text-fg-muted" data-testid="job-progress">{t('jobs.imagesIndexed', { count: indexed })}</span>}
          {pictures && (
            <span className="block mt-1 text-xs text-fg-muted" data-testid="job-progress">
              <span className="block">{t('jobs.picturesChecked', { count: pictures.checked })}</span>
              <span className="block">{t('jobs.picturesWritten', { count: pictures.written })}</span>
            </span>
          )}
          <TranscriptCounts lines={transcriptLines(job)} />
        </td>
        <td {...stackTable.cell(t('jobs.colError'))} className={`${TD} ${WIDE} max-w-md`}>{job.lastError && job.status !== 'succeeded' ? <JobErrorText error={job.lastError} /> : null}</td>
        <td {...stackTable.cell(t('jobs.colUpdated'))} className={`${TD} ${WIDE} text-fg-muted whitespace-nowrap`}>
          <CellTime value={job.updatedAt} />
        </td>
        <td {...stackTable.cell(t('content.actions'))} className={`${TD} max-md:pt-0 empty:hidden`}>
          <JobActionButtons job={job} permissions={permissions} action={action} onCancelAsk={onCancelAsk} />
        </td>
      </tr>
      {log.panel && (
        <tr {...stackTable.row} className="border-b border-border last:border-0" data-testid="job-log-row">
          <td {...stackTable.cell(t('jobs.logTitle'))} colSpan={5} className="px-3 sm:px-4 pb-3">
            {log.panel}
          </td>
        </tr>
      )}
    </>
  );
}

/**
 * Jobs as a table (Jobs page, Errors page): job and item, status with attempts n/max and the next try,
 * the last error in plain words, when it changed, Retry and Cancel, and each job's log.
 */
export function JobsTable({ jobs, permissions, testId = 'jobs-table' }: { jobs: AdminJob[]; permissions: AdminContentPermission[]; testId?: string }) {
  const { t } = useLanguage();
  const action = useContentAction();
  const { error, message } = action;
  const cancel = useJobCancel(action);
  useRefreshWhile(jobs.some(isActiveJob));
  const th = TH;
  const wide = WIDE;
  return (
    <div>
      <ActionFeedback error={error} message={message} />
      <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
        <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid={testId}>
          <caption className="sr-only">{t('jobs.tableCaption')}</caption>
          {/* A phone stacks each job's cells, each led by its column's name (components/stack-table.ts) */}
          <thead {...stackTable.rowgroup} className="border-b border-border">
            <tr {...stackTable.row}>
              <th {...stackTable.columnheader} className={th} scope="col">{t('jobs.colJob')}</th>
              <th {...stackTable.columnheader} className={th} scope="col">{t('jobs.colStatus')}</th>
              <th {...stackTable.columnheader} className={`${th} ${wide}`} scope="col">{t('jobs.colError')}</th>
              <th {...stackTable.columnheader} className={`${th} ${wide}`} scope="col">{t('jobs.colUpdated')}</th>
              <th {...stackTable.columnheader} className={th} scope="col"><span className="sr-only">{t('content.actions')}</span></th>
            </tr>
          </thead>
          <tbody {...stackTable.rowgroup}>
            {jobs.map((job) => (
              <JobRow key={job.id} job={job} permissions={permissions} action={action} onCancelAsk={cancel.ask} />
            ))}
          </tbody>
        </table>
      </div>
      {cancel.dialog}
    </div>
  );
}
