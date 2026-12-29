'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { deleteStaleUploads, keepStaleUploads, retryStaleUploads } from '@/lib/api/admin';
import type { ActionResult } from '@/lib/api/errors';
import type { StaleUploadActionResult, StaleUploadItem } from '@/lib/api/types';
import type { Locale } from '@/i18n/config';
import { useLanguage } from '@/i18n/I18nProvider';
import { useConfirm } from '@/components/content/actions';
import { formatDate, type MessageKey } from '@/i18n/translate';
import { ErrorAlert, cardClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { STATE_LABEL, STATE_TONE, TYPE_LABEL, actionsFor, bunnyLabel, createdAt, formatAge, reasonLabel } from './labels';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { formatUnit } from '@al-ummah/shared-types';

import { stackTable } from '@/components/stack-table';
import { Tip } from '@/components/help/Tip';
import { LocalTime } from '@/components/LocalTime';
import { CellRich, CellTime, CellValue } from '@/components/list/Cell';
const thClass = 'text-start px-3 py-3 text-fg-muted font-medium whitespace-nowrap';
const tdClass = 'px-3 py-3 align-top text-sm';

/**
 * Stale uploads with their Bunny status and age. Delete now, Keep and Retry
 * apply to the selected rows; each goes through admin-api (permission +
 * audit) and queues the reaper's check in api-videos.
 */
export function StaleUploadsTable({ items, locale, now }: { items: StaleUploadItem[]; locale: Locale; now: number }) {
  const router = useRouter();
  const { t } = useLanguage();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const ids = useId();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const chosen = items.filter((i) => selected.has(i.videoId));
  const allSelected = items.length > 0 && selected.size === items.length;
  const can = {
    delete: chosen.length > 0 && chosen.every((i) => actionsFor(i).delete),
    keep: chosen.length > 0 && chosen.every((i) => actionsFor(i).keep),
    retry: chosen.length > 0 && chosen.every((i) => actionsFor(i).retry),
  };

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function run(name: string, action: (ids: string[]) => Promise<ActionResult<StaleUploadActionResult>>, done: MessageKey) {
    const list = chosen.map((i) => i.videoId);
    setBusy(name);
    setError(null);
    setNotice(null);
    let result: ActionResult<StaleUploadActionResult>;
    try {
      result = await action(list);
    } catch (e) {
      logger.error('[stale-uploads] Action request failed', { name, error: e instanceof Error ? e.message : String(e) });
      result = { ok: false, status: 0, error: 'request failed' };
    }
    setBusy(null);
    if (!result.ok) {
      logger.warn('[stale-uploads] Action failed', { name, status: result.status });
      setError(result.status === 401 ? t('errors.notAuthenticated') : t('staleUploads.actionFailed'));
      return;
    }
    setNotice(t(done, { count: list.length }));
    setSelected(new Set());
    router.refresh();
  }

  // Bulk delete at Bunny: the admin types the delete word first
  const deleteNow = async () => {
    const confirmed = await confirm({
      title: t('confirmDialog.staleDeleteTitle'),
      body: t('staleUploads.confirmDelete', { count: chosen.length }),
      confirmLabel: t('staleUploads.deleteNow'),
      typeToConfirm: t('confirmDialog.deleteWord'),
      danger: true,
      testId: 'stale-delete-confirm',
    });
    if (!confirmed) return;
    void run('delete', deleteStaleUploads, 'staleUploads.queuedDelete');
  };

  if (items.length === 0) {
    return <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="stale-empty">{t('staleUploads.empty')}</div>;
  }

  return (
    <div className="space-y-3">
      {confirmDialog}
      <div className="flex flex-wrap items-center gap-3" role="toolbar" aria-label={t('staleUploads.tableCaption')}>
        <span className="text-sm text-fg-muted tabular-nums" aria-live="polite">{t('staleUploads.selected', { count: chosen.length })}</span>
        <button type="button" onClick={deleteNow} disabled={!can.delete || busy !== null} className={`${primaryButtonClass}`} data-testid="stale-delete">
          {t('staleUploads.deleteNow')}
        </button>
        <button type="button" onClick={() => run('keep', keepStaleUploads, 'staleUploads.queuedKeep')} disabled={!can.keep || busy !== null} className={`${secondaryButtonClass}`} data-testid="stale-keep">
          {t('staleUploads.keep')}
        </button>
        <button type="button" onClick={() => run('retry', retryStaleUploads, 'staleUploads.queuedRetry')} disabled={!can.retry || busy !== null} className={`${secondaryButtonClass}`} data-testid="stale-retry">
          {t('staleUploads.retry')}
        </button>
      </div>
      {error && <ErrorAlert testId="stale-action-error">{error}</ErrorAlert>}
      {notice && <p role="status" className="text-success-fg text-sm">{notice}</p>}

      <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
        <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="stale-table">
          <caption className="sr-only">{t('staleUploads.tableCaption')}</caption>
          <thead {...stackTable.rowgroup} className="border-b border-border">
            <tr {...stackTable.row}>
              <th {...stackTable.columnheader} className={thClass} scope="col">
                <input
                  type="checkbox"
                  id={`${ids}-all`}
                  aria-label={t('staleUploads.selectAll')}
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(items.map((i) => i.videoId)))}
                  className="h-4 w-4 accent-accent"
                />
              </th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colVideo')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colType')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colBunny')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colAge')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colActivity')}</th>
              <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colState')}</th>
            </tr>
          </thead>
          <tbody {...stackTable.rowgroup}>
            {items.map((item) => {
              const title = item.record?.title || item.bunny?.title || item.videoId;
              const activity = item.record?.lastActivityAt;
              const reason = reasonLabel(t, item);
              return (
                <tr {...stackTable.row} key={item.videoId} className="border-b border-border last:border-0" data-video-id={item.videoId} data-status={item.status}>
                  <td {...stackTable.cell(t('mediaBackfill.select'))} className={tdClass}>
                    <input
                      type="checkbox"
                      aria-label={t('staleUploads.selectRow', { title })}
                      checked={selected.has(item.videoId)}
                      onChange={() => toggle(item.videoId)}
                      className="h-4 w-4 accent-accent"
                    />
                  </td>
                  <td {...stackTable.cell(t('staleUploads.colVideo'))} className={tdClass}>
                    {/* The title in its own direction, on the page's start side like the id under it */}
                    <div className="font-medium text-fg"><bdi>{title}</bdi></div>
                    <CellValue value={item.videoId} kind="id" className="text-fg-subtle text-xs" />
                  </td>
                  <td {...stackTable.cell(t('staleUploads.colType'))} className={tdClass}><CellValue value={t(TYPE_LABEL[item.target])} /></td>
                  <td {...stackTable.cell(t('staleUploads.colBunny'))} className={tdClass}>
                    <div>{bunnyLabel(t, item.bunny)}</div>
                    {typeof item.offset?.value === 'number' && <div className="text-fg-subtle text-xs tabular-nums">{formatUnit(locale, item.offset.value, 'byte', { maximumFractionDigits: 0 })}</div>}
                  </td>
                  <td {...stackTable.cell(t('staleUploads.colAge'))} className={`${tdClass} tabular-nums`}>
                    {createdAt(item) ? <Tip text={formatDate(createdAt(item)!, locale, true)}>{formatAge(t, createdAt(item), now)}</Tip> : formatAge(t, createdAt(item), now)}
                  </td>
                  <td {...stackTable.cell(t('staleUploads.colActivity'))} className={tdClass}>{activity ? <CellTime value={activity} /> : t('staleUploads.unknown')}</td>
                  <td {...stackTable.cell(t('staleUploads.colState'))} className={tdClass}>
                    <span className={`px-2 py-1 text-sm rounded font-medium whitespace-nowrap ${STATE_TONE[item.status]}`} data-testid="stale-state">
                      {t(STATE_LABEL[item.status])}
                    </span>
                    {reason && <div className="text-fg-muted text-xs mt-1 max-w-xs" data-testid="stale-reason"><bdi>{reason}</bdi></div>}
                    {item.status === 'checking' && item.nextCheckAt && (
                      <div className="text-fg-subtle text-xs mt-1">{fillNodes(t('staleUploads.nextCheck'), { date: <LocalTime value={item.nextCheckAt} withTime /> })}</div>
                    )}
                    {item.status === 'kept' && item.keptBy && <div className="text-fg-subtle text-xs mt-1">{fillNodes(t('staleUploads.keptBy'), { actor: <UserName id={item.keptBy} showEmail={false} copy /> })}</div>}
                    {item.lastError && (
                      <CellRich value={item.lastError} kind="error" className="aun-cell-wrap text-danger-fg text-xs mt-1 max-w-xs">{t('staleUploads.attempts', { count: item.attempts ?? 0, error: item.lastError })}</CellRich>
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
