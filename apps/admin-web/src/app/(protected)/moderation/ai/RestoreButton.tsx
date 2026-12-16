'use client';

/**
 * One-click Restore of an item the AI hid (signals list): the same restore as the signal page's.
 * `restoreItem` is the API call (RestoreAction passes it), so this renders and tests without the API client.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLanguage } from '@/i18n/I18nProvider';
import { secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';

export function RestoreButton({ signalId, restoreItem, fullWidth = false }: { signalId: string; restoreItem: (id: string) => Promise<{ ok: boolean; status?: number }>; /** Phone cards: the button spans the card */ fullWidth?: boolean }) {
  const router = useRouter();
  const { t } = useLanguage();
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'failed'>('idle');

  async function restore() {
    setState('busy');
    try {
      const result = await restoreItem(signalId);
      if (!result.ok) {
        logger.warn('[ai-moderation] Restore failed', { signalId, status: result.status });
        setState('failed');
        return;
      }
      setState('done');
      router.refresh();
    } catch (e) {
      reportError(e, { shown: true, extra: { signalId, action: 'restore' } });
      setState('failed');
    }
  }

  if (state === 'done') return <span role="status" className="text-sm text-fg-muted" data-testid="ai-row-restored">{t('ai.restoredRow')}</span>;
  return (
    <span className={fullWidth ? 'flex w-full flex-col items-stretch gap-1' : 'inline-flex flex-col items-start gap-1'}>
      <button
        type="button"
        onClick={restore}
        disabled={state === 'busy'}
        aria-busy={state === 'busy'}
        aria-label={t('ai.restoreRowLabel', { id: signalId.slice(0, 8) })}
        className={fullWidth ? `${secondaryButtonClass} w-full justify-center text-center` : `${secondaryButtonClass} py-1.5 px-3 text-sm`}
        data-testid="ai-row-restore"
      >
        {state === 'busy' ? t('ai.working') : t('ai.restoreRow')}
      </button>
      {state === 'failed' && <span role="alert" className="text-xs text-danger-fg">{t('ai.actionFailed')}</span>}
    </span>
  );
}
