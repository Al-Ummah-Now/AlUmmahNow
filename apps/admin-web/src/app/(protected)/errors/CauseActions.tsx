'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { dismissNeedsActionCause, retryNeedsActionCause } from '@/lib/api/admin';
import { useLanguage } from '@/i18n/I18nProvider';
import { logger } from '@/lib/logger-client';

const button =
  'px-3 py-2 rounded border border-border bg-surface-2 hover:bg-surface-hover text-fg text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-focus aun-disabled-secondary';
const primary =
  'px-3 py-2 rounded border border-accent bg-accent text-on-accent hover:opacity-90 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-focus aun-disabled-primary';

/**
 * One cause's buttons (#2198): Retry all queues one run over its items (admin-api runs each item's
 * own Retry, with backoff; a run that gives up flags the admin), Dismiss all closes them.
 */
export function CauseActions({ groupId, cause, canRetry }: { groupId: string; cause: string | null; canRetry: boolean }) {
  const router = useRouter();
  const { t } = useLanguage();
  const [busy, setBusy] = useState<'retry' | 'dismiss' | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function run(kind: 'retry' | 'dismiss') {
    setBusy(kind);
    setMessage(null);
    try {
      if (kind === 'retry') {
        const result = await retryNeedsActionCause(groupId, cause);
        if (result.ok) setMessage({ ok: true, text: t('errorsPage.retryAllQueued', { count: result.data.queued }) });
        else if (result.status === 409) setMessage({ ok: false, text: t('errorsPage.retryAllNone') });
        else {
          logger.warn('[errors] Retry all refused', { groupId, cause, status: result.status });
          setMessage({ ok: false, text: t('errorsPage.failed') });
        }
      } else {
        const result = await dismissNeedsActionCause(groupId, cause);
        if (result.ok) setMessage({ ok: true, text: t('errorsPage.dismissAllDone', { count: result.data.closed }) });
        else {
          logger.warn('[errors] Dismiss all refused', { groupId, cause, status: result.status });
          setMessage({ ok: false, text: t('errorsPage.failed') });
        }
      }
    } catch (e) {
      logger.error('[errors] Cause action failed', { groupId, cause, kind, error: e instanceof Error ? e.message : String(e) });
      setMessage({ ok: false, text: t('errorsPage.failed') });
    }
    setBusy(null);
    router.refresh();
  }

  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="cause-actions">
      {canRetry && (
        <button type="button" className={primary} disabled={!!busy} onClick={() => run('retry')} data-testid="cause-retry-all">
          {busy === 'retry' ? t('errorsPage.working') : t('errorsPage.retryAll')}
        </button>
      )}
      <button type="button" className={button} disabled={!!busy} onClick={() => run('dismiss')} data-testid="cause-dismiss-all">
        {busy === 'dismiss' ? t('errorsPage.working') : t('errorsPage.dismissAll')}
      </button>
      {message && (
        <span role="status" className={`text-sm ${message.ok ? 'text-fg-muted' : 'text-danger-fg'}`} data-testid="cause-action-message">
          {message.text}
        </span>
      )}
    </div>
  );
}
