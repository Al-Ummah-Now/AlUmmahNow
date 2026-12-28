'use client';

import { useEffect, useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { formatBytes, type AdminContentPermission, type AdminUploadRow } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatDate, formatNumber } from '@/i18n/translate';
import { adminVideoTitle } from '@/lib/video-title';
import { JobRetry } from '@/components/AdminJobActions';
import { LocalTime } from '@/components/LocalTime';
import { canRetryJob } from '@/components/content/job-helpers';
import { JobErrorText, JobTiming } from '@/components/content/job-parts';
import { Tip } from '@/components/help/Tip';
import { CellValue } from '@/components/list/Cell';
import { RelativeTime, StatusChip } from '@/components/list/StatusChip';
import { stackTable } from '@/components/stack-table';
import { appText, arrivedPercent, opensAtOnce, REASON_TEXT, sendFailed, sendText, shownSpeed, speedText, STATE_LABEL, STATE_TONE } from './view';

/** How often the page reads again while an upload moves (the server notes one every 15 seconds). */
const REFRESH_MS = 15_000;

const thClass = 'px-3 py-3 text-start font-medium text-fg-muted';
const tdClass = 'px-3 py-3 align-top text-sm';
const COLUMNS = 7;

export function UploadsTable({ items, permissions }: { items: AdminUploadRow[]; permissions: readonly AdminContentPermission[] }) {
  const { t } = useLanguage();
  const router = useRouter();
  const moving = items.some((row) => row.state === 'uploading');
  useEffect(() => {
    if (!moving) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') router.refresh();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [moving, router]);

  return (
    <div className="upload-list-box relative">
      <table {...stackTable.table} className={`upload-list aun-fit w-full ${stackTable.className}`} data-testid="uploads-table">
        <caption className="sr-only">{t('mediaUploads.title')}</caption>
        <thead {...stackTable.rowgroup}>
          <tr {...stackTable.row} className="text-sm">
            <th {...stackTable.columnheader} scope="col" className={thClass}>{t('mediaUploads.colVideo')}</th>
            <th {...stackTable.columnheader} scope="col" className={`${thClass} md:w-[16%]`}>{t('mediaUploads.colArrived')}</th>
            <th {...stackTable.columnheader} scope="col" className={`${thClass} md:w-[10%]`}>{t('mediaUploads.colSpeed')}</th>
            <th {...stackTable.columnheader} scope="col" className={`${thClass} md:w-[9%]`}>{t('mediaUploads.colBreaks')}</th>
            <th {...stackTable.columnheader} scope="col" className={`${thClass} md:w-[13%]`}>{t('mediaUploads.colLast')}</th>
            <th {...stackTable.columnheader} scope="col" className={`${thClass} md:w-[14%]`}>{t('mediaUploads.colApp')}</th>
            <th {...stackTable.columnheader} scope="col" className={`${thClass} md:w-[19%]`}>{t('mediaUploads.colState')}</th>
          </tr>
        </thead>
        {items.map((row) => (
          <UploadRow key={row.videoId} row={row} permissions={permissions} />
        ))}
      </table>
    </div>
  );
}

function UploadRow({ row, permissions }: { row: AdminUploadRow; permissions: readonly AdminContentPermission[] }) {
  const { t, locale } = useLanguage();
  const panelId = useId();
  const [open, setOpen] = useState(() => opensAtOnce(row));
  const title = adminVideoTitle({ id: row.videoId, title: row.title, titleLocalized: row.titleLocalized }, locale) ?? t('mediaUploads.untitled');
  const channel = row.channelId ? adminVideoTitle({ id: row.channelId, title: row.channelName, titleLocalized: row.channelNameLocalized }, locale) : null;
  const app = appText(t, row);
  return (
    <tbody {...stackTable.rowgroup} data-testid="upload-row" data-video-id={row.videoId} data-state={row.state}>
      <tr {...stackTable.row}>
        <th {...stackTable.rowheader} scope="row" className={`${tdClass} text-start font-normal`}>
          {/* A deleted video has no page to open */}
          <CellValue value={title} href={row.reason === 'deleted' ? undefined : `/videos/${encodeURIComponent(row.videoId)}`} className="aun-cell-two block font-medium" linkTestId="upload-video" />
          {channel && <CellValue value={channel} className="block text-xs text-fg-muted" testId="upload-channel" />}
        </th>
        <td {...stackTable.cell(t('mediaUploads.colArrived'))} className={tdClass}>
          <span className="tabular-nums" data-testid="upload-arrived">{arrivedPercent(row, locale)}</span>{' '}
          <span className="inline-block text-xs text-fg-muted">{t('mediaUploads.sizeOf', { stored: formatBytes(locale, row.stored), total: formatBytes(locale, row.fileSize) })}</span>
        </td>
        <td {...stackTable.cell(t('mediaUploads.colSpeed'))} className={tdClass}><CellValue value={speedText(t, locale, shownSpeed(row))} testId="upload-speed" /></td>
        <td {...stackTable.cell(t('mediaUploads.colBreaks'))} className={`${tdClass} tabular-nums`}>{formatNumber(row.breaks, locale)}</td>
        <td {...stackTable.cell(t('mediaUploads.colLast'))} className={tdClass}>{row.lastByteAt ? <RelativeTime value={row.lastByteAt} /> : '—'}</td>
        <td {...stackTable.cell(t('mediaUploads.colApp'))} className={tdClass}>
          <CellValue value={app.full} short={app.name} className="aun-cell-two" testId="upload-app" />
          {app.version && <span className="block text-xs text-fg-muted"><bdi dir="ltr">{app.version}</bdi></span>}
        </td>
        <td role="cell" className={tdClass}>
          <span className="flex items-center gap-1 justify-between">
            <StatusChip tone={STATE_TONE[row.state]} label={t(STATE_LABEL[row.state])} help="media.upload-state" testId="upload-state" />
            <button
              type="button"
              aria-expanded={open}
              aria-controls={open ? panelId : undefined}
              aria-label={t('mediaUploads.details', { title })}
              onClick={() => setOpen(!open)}
              className="inline-flex size-9 shrink-0 items-center justify-center rounded text-fg-muted hover:bg-surface-hover hover:text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus -my-2"
              data-testid="upload-toggle"
            >
              <svg aria-hidden="true" data-help-exempt="the arrow of the labelled button" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={open ? 'rotate-180' : undefined}>
                <path d="m4 6 4 4 4-4" />
              </svg>
            </button>
          </span>
        </td>
      </tr>
      {open && (
        <tr {...stackTable.row}>
          <td role="cell" colSpan={COLUMNS} className="px-3 pb-4 pt-0">
            <UploadDetails id={panelId} row={row} permissions={permissions} />
          </td>
        </tr>
      )}
    </tbody>
  );
}

function Fact({ label, children, testId, wide = false }: { label: string; children: React.ReactNode; testId?: string; wide?: boolean }) {
  return (
    <div className={wide ? 'min-w-0 max-xl:col-span-2' : 'min-w-0'}>
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-sm text-fg" data-testid={testId}>{children}</dd>
    </div>
  );
}

function UploadDetails({ id, row, permissions }: { id: string; row: AdminUploadRow; permissions: readonly AdminContentPermission[] }) {
  const { t, locale } = useLanguage();
  const send = row.bunnySend;
  const job = send?.job;
  return (
    <div id={id} className="rounded-lg bg-bg p-4" data-testid="upload-details">
      {row.reason && (
        <div className="mb-3" data-testid="upload-reason">
          <p className="text-sm font-semibold text-fg">{t('mediaUploads.why')}</p>
          <p className="text-sm text-fg">{t(REASON_TEXT[row.reason])}</p>
          {row.said && <CellValue value={row.said} kind="error" className="aun-cell-wrap block text-xs text-fg-muted" testId="upload-said" />}
        </div>
      )}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 md:grid-cols-3 xl:grid-cols-6">
        <Fact label={t('mediaUploads.started')}><LocalTime value={row.startedAt} withTime /></Fact>
        <Fact label={t('mediaUploads.averageSpeed')} testId="upload-average">{speedText(t, locale, row.averageSpeed) ?? '—'}</Fact>
        {row.lastBreakAt && (
          <Fact label={t('mediaUploads.lastBreak')} testId="upload-break">
            <LocalTime value={row.lastBreakAt} withTime />
            {row.storageFailed && <span className="block text-xs text-fg-muted">{t('mediaUploads.storageFailed')}</span>}
          </Fact>
        )}
        {row.finishBy && <Fact label={t('mediaUploads.removedAfter')} testId="upload-removed">{t('mediaUploads.unlessMore', { date: formatDate(row.finishBy, locale) })}</Fact>}
        <Fact label={t('mediaUploads.uploadId')} wide><CellValue value={row.uploadId} kind="id" /></Fact>
      </dl>
      {send && (
        <div className="mt-4 border-t border-border pt-3" data-testid="upload-send" data-status={job?.status ?? 'later'}>
          <p className="text-sm font-semibold text-fg"><Tip help="media.bunny-send">{t('mediaUploads.send.title')}</Tip></p>
          <p className="text-sm text-fg">{sendText(t, locale, send)}</p>
          {job && !sendFailed(row) && <JobTiming job={job} />}
          {job?.lastError && <div className="mt-1"><JobErrorText error={job.lastError} testId="upload-send-error" /></div>}
          {job && sendFailed(row) && canRetryJob(job, permissions) && <div className="mt-2"><JobRetry id={job.id} /></div>}
        </div>
      )}
    </div>
  );
}
