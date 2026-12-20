'use client';

import { useState } from 'react';
import Link from '@/components/AppLink';
import { useRouter } from 'next/navigation';
import { retryMediaJobs } from '@/lib/api/admin';
import { transcodeErrorReason, type VideoFailure } from '@al-ummah/shared-types';
import { resolutionsLabel } from '@/lib/resolution-label';
import { REASON_LABEL } from './troubleshoot-view';
import type { MediaJob } from '@/lib/api/types';
import { FailureWhy } from '@/components/content/failure';
import { useRetryConfirm } from '@/components/content/failure-retry';
import { useLanguage } from '@/i18n/I18nProvider';
import { ErrorAlert, linkClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { deliveryFormats } from './format';
import { JOB_STATUS_LABEL, jobSeconds } from './metrics';
import { stackTable } from '@/components/stack-table';

import { Tip } from '@/components/help/Tip';
import { CellValue } from '@/components/list/Cell';
const thClass = 'text-start px-3 py-3 text-fg-muted font-medium whitespace-nowrap';
const tdClass = 'px-3 py-3 align-top text-sm';

const statusChip: Record<string, string> = {
  queued: 'bg-chip-pending-bg text-chip-pending-fg',
  transcoding: 'bg-chip-reviewing-bg text-chip-reviewing-fg',
  ready: 'bg-chip-resolved-bg text-chip-resolved-fg',
  failed: 'bg-danger-bg text-danger-fg',
  cancelled: 'bg-chip-dismissed-bg text-chip-dismissed-fg',
};

type T = ReturnType<typeof useLanguage>['t'];

/** A transcode's state as a chip (Media › Processing rows and the transcodes list). */
export function JobStatusChip({ status, t }: { status: string; t: T }) {
  return (
    <Tip help="media.transcode-status" className={`px-2 py-1 text-sm rounded font-medium whitespace-nowrap ${statusChip[status] ?? 'bg-chip-dismissed-bg text-chip-dismissed-fg'}`}>
      {JOB_STATUS_LABEL[status] ? t(JOB_STATUS_LABEL[status]) : status}
    </Tip>
  );
}

/** Why a transcode failed, in the reader's words, with the transcoder's own code beside it (small, Latin) for searching the logs. */
export function JobReason({ error, t }: { error: string; t: T }) {
  const reason = transcodeErrorReason(error);
  return reason && reason !== 'unknown' ? (
    <>
      <span className="text-danger-fg">{t(REASON_LABEL[reason])}</span>
      {/* Its own line, at the cell's start edge (the code reads left to right inside it) */}
      <div><code className="text-xs text-fg-muted" dir="ltr">{reason}</code></div>
    </>
  ) : (
    <code className="text-xs text-danger-fg break-all" dir="ltr">{error}</code>
  );
}

/** Recent R2 transcodes; a failed one has "Transcode again" (admin-api, audited per video). */
export function JobsTable({ jobs, failures }: { jobs: MediaJob[]; /** Why the failed ones failed, by video */ failures: Readonly<Record<string, VideoFailure>> }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const f = deliveryFormats(locale);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const { mayRetry, dialog } = useRetryConfirm(failures);

  async function retry(id: string) {
    if (!(await mayRetry([id]))) return;
    setBusy(id);
    setError(null);
    setNotice(null);
    try {
      const result = await retryMediaJobs([id]);
      if (!result.ok) {
        logger.warn('[delivery] Transcode again failed', { status: result.status });
        setError(result.status === 401 ? t('errors.notAuthenticated') : t('mediaDelivery.retryFailed'));
        return;
      }
      setNotice(t('mediaDelivery.retried', { video: id }));
      router.refresh();
    } catch (e) {
      logger.error('[delivery] Transcode again request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('mediaDelivery.retryFailed'));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3">
      {dialog}
      {error && <ErrorAlert testId="delivery-retry-error">{error}</ErrorAlert>}
      <p role="status" className="text-sm text-fg empty:hidden" data-testid="delivery-retry-notice">{notice}</p>
      <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
        <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="delivery-jobs">
          <caption className="sr-only">{t('mediaDelivery.jobsCaption')}</caption>
          <thead {...stackTable.rowgroup} className="border-b border-border">
            <tr {...stackTable.row}>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('mediaDelivery.colStatus')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('mediaDelivery.colVideo')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('mediaDelivery.colTime')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('mediaDelivery.colRungs')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('mediaDelivery.colContainer')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('mediaDelivery.colError')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('mediaDelivery.colActions')}</th>
            </tr>
          </thead>
          <tbody {...stackTable.rowgroup}>
            {jobs.map((job) => {
              const seconds = jobSeconds(job);
              const why = job.status === 'failed' ? failures[job.video_id] : undefined;
              return (
                <tr {...stackTable.row} key={job.video_id} className="border-b border-border last:border-0" data-video-id={job.video_id} data-status={job.status}>
                  <td {...stackTable.cell(t('mediaDelivery.colStatus'))} className={tdClass}>
                    <JobStatusChip status={job.status} t={t} />
                  </td>
                  <td {...stackTable.cell(t('mediaDelivery.colVideo'))} className={`${tdClass} ${why ? 'md:min-w-[17rem]' : ''}`}>
                    {why?.title ? (
                      <Link href={`/videos/${encodeURIComponent(job.video_id)}`} className={linkClass}><bdi>{why.title}</bdi></Link>
                    ) : (
                      <Link href={`/videos/${encodeURIComponent(job.video_id)}`} className={`${linkClass} inline-block max-w-full truncate align-bottom font-mono text-xs`} title={job.video_id}>{job.video_id}</Link>
                    )}
                    {why && <FailureWhy failure={why} t={t} className="mt-1" />}
                  </td>
                  <td {...stackTable.cell(t('mediaDelivery.colTime'))} className={`${tdClass} tabular-nums whitespace-nowrap`}><CellValue value={seconds === null ? '—' : f.duration(seconds)} /></td>
                  <td {...stackTable.cell(t('mediaDelivery.colRungs'))} className={tdClass}><CellValue value={job.rungs ? resolutionsLabel(job.rungs, t, locale) : '—'} /></td>
                  <td {...stackTable.cell(t('mediaDelivery.colContainer'))} className={`${tdClass} tabular-nums`}><CellValue value={job.container_seconds == null ? '—' : f.integer(job.container_seconds)} /></td>
                  <td {...(job.error ? stackTable.cell(t('mediaDelivery.colError')) : { role: 'cell' })} className={`${tdClass} max-w-xs break-words`} data-testid="delivery-job-error">
                    {job.error && <JobReason error={job.error} t={t} />}
                  </td>
                  <td role="cell" className={tdClass}>
                    {(job.status === 'failed' || job.status === 'cancelled') && (
                      <button
                        type="button"
                        className={`${secondaryButtonClass} !py-2 !px-3 text-sm`}
                        disabled={busy !== null}
                        onClick={() => retry(job.video_id)}
                        data-testid="delivery-retry"
                      >
                        {busy === job.video_id ? t('mediaDelivery.retrying') : t('mediaDelivery.retry')}
                        <span className="sr-only"> {why?.title ?? job.video_id}</span>
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
