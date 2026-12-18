'use client';

/**
 * "Retry all failed" on the Jobs page's Failed view (owner, 2026-12-01). It retries every failed job the page's
 * filters (kind, item) show, on every page, not only the jobs listed: admin-api counts them for the confirm and
 * queues one "Retry all failed" admin job, which retries each through the job's own Retry. Only kinds this admin's
 * own Retry may rerun are counted; the rest stay as they are. After the confirm it shows how the retried jobs are
 * doing (queued, done, failed again) and refreshes the list as they move.
 */
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { RETRY_FAILED_MAX, type RetryFailedProgress } from '@al-ummah/shared-types';
import { countRetryableFailed, getRetryFailedProgress, startRetryFailed, type RetryFailedFilterInput } from '@/lib/api/content';
import { useLanguage } from '@/i18n/I18nProvider';
import { logger } from '@/lib/logger-client';
import { ConfirmDialog } from './actions';
import { primarySmallButtonClass } from './parts';

/** How often the progress line asks again while retried jobs are still running */
export const RETRY_ALL_POLL_MS = 3000;

type Phase =
  | { at: 'idle' }
  | { at: 'counting' }
  | { at: 'confirm'; count: number; requestId: string }
  | { at: 'starting' }
  | { at: 'running'; jobId: string; progress: RetryFailedProgress | null };

/** A fresh id for one confirm: the same one again (a double click, a resent request) finds the run it started. */
function newRequestId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Whether a run has nothing more to report: the bulk job finished and every job it queued again is done or failed. */
export function retryAllSettled(progress: RetryFailedProgress | null): boolean {
  if (!progress) return false;
  const finished = progress.job.status === 'succeeded' || progress.job.status === 'failed' || progress.job.status === 'cancelled';
  return finished && progress.pending === 0;
}

export function RetryAllFailed({ filter, failedShown }: { filter: RetryFailedFilterInput; /** Failed jobs the list shows now: none hides the button */ failedShown: number }) {
  const { t } = useLanguage();
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>({ at: 'idle' });
  const [message, setMessage] = useState<{ tone: 'error' | 'info'; text: string } | null>(null);
  const sent = useRef<string | null>(null);

  async function ask() {
    setMessage(null);
    setPhase({ at: 'counting' });
    const result = await countRetryableFailed(filter).catch((error: unknown) => {
      logger.error('[jobs] Retry all: count failed', { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    if (!result || !result.ok) {
      setPhase({ at: 'idle' });
      setMessage({ tone: 'error', text: t('jobs.retryAll.countFailed') });
      return;
    }
    if (result.data.count === 0) {
      setPhase({ at: 'idle' });
      setMessage({ tone: 'info', text: t('jobs.retryAll.none') });
      return;
    }
    setPhase({ at: 'confirm', count: result.data.count, requestId: newRequestId() });
  }

  async function start(requestId: string) {
    // One run per confirm, however many times it is sent
    if (sent.current === requestId) return;
    sent.current = requestId;
    setPhase({ at: 'starting' });
    const result = await startRetryFailed(requestId, filter).catch((error: unknown) => {
      logger.error('[jobs] Retry all: start failed', { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    if (!result || !result.ok) {
      setPhase({ at: 'idle' });
      setMessage({ tone: 'error', text: t('jobs.retryAll.startFailed') });
      return;
    }
    setPhase({ at: 'running', jobId: result.data.id, progress: null });
  }

  // While a run is going: ask where it is, and refresh the list as its jobs move
  const runningId = phase.at === 'running' ? phase.jobId : null;
  useEffect(() => {
    if (!runningId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = '';
    const poll = async () => {
      const result = await getRetryFailedProgress(runningId).catch(() => null);
      if (stopped) return;
      if (result?.ok) {
        const p = result.data;
        setPhase({ at: 'running', jobId: runningId, progress: p });
        const key = `${p.job.status}:${p.queued}:${p.succeeded}:${p.failed}`;
        if (key !== last) {
          last = key;
          router.refresh();
        }
        if (retryAllSettled(p)) return;
      } else {
        logger.warn('[jobs] Retry all: progress could not be read', { jobId: runningId });
      }
      timer = setTimeout(poll, RETRY_ALL_POLL_MS);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [runningId, router]);

  const busy = phase.at === 'counting' || phase.at === 'starting' || (phase.at === 'running' && !retryAllSettled(phase.progress));
  const progress = phase.at === 'running' ? phase.progress : null;
  // Nothing failed: nothing to retry (kept while a run reports, so its progress stays in view)
  if (failedShown === 0 && phase.at !== 'running' && !message) return null;

  return (
    <div className="flex flex-col gap-2 sm:items-end" data-testid="jobs-retry-all">
      {failedShown > 0 && (
        <button type="button" className={`${primarySmallButtonClass} min-h-11 sm:min-h-0`} disabled={busy} onClick={() => void ask()} data-testid="jobs-retry-all-button">
          {phase.at === 'counting' ? t('jobs.retryAll.counting') : phase.at === 'starting' ? t('content.working') : t('jobs.retryAll.button')}
        </button>
      )}
      {phase.at === 'running' && (
        <p role="status" className="text-sm text-fg-muted tabular-nums [text-wrap:balance]" data-testid="jobs-retry-all-progress">
          {!progress || (progress.queued === 0 && !retryAllSettled(progress))
            ? t('jobs.retryAll.queuing')
            : t(retryAllSettled(progress) ? 'jobs.retryAll.finished' : 'jobs.retryAll.progress', { queued: progress.queued, done: progress.succeeded, failed: progress.failed })}
        </p>
      )}
      {message && (
        <p role={message.tone === 'error' ? 'alert' : 'status'} className={`text-sm [text-wrap:balance] ${message.tone === 'error' ? 'text-danger-fg' : 'text-fg-muted'}`} data-testid="jobs-retry-all-message">
          {message.text}
        </p>
      )}
      <ConfirmDialog
        open={phase.at === 'confirm'}
        onCancel={() => setPhase({ at: 'idle' })}
        onConfirm={() => {
          if (phase.at === 'confirm') void start(phase.requestId);
        }}
        title={t('jobs.retryAll.title')}
        body={t('jobs.retryAll.body', { count: phase.at === 'confirm' ? phase.count : 0 })}
        bullets={[
          ...(filter.kind || (filter.targetKind && filter.targetId) ? [t('jobs.retryAll.filtered')] : []),
          t('jobs.retryAll.skipped'),
          ...(phase.at === 'confirm' && phase.count >= RETRY_FAILED_MAX ? [t('jobs.retryAll.capped', { max: RETRY_FAILED_MAX })] : []),
        ]}
        confirmLabel={t('jobs.retryAll.confirm', { count: phase.at === 'confirm' ? phase.count : 0 })}
        cancelLabel={t('jobs.retryAll.keep')}
        testId="jobs-retry-all"
      />
    </div>
  );
}
