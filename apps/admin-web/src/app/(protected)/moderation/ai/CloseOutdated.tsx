'use client';

/**
 * "Close flags on edited texts": flags made on a text that was changed and checked again since. It counts first, asks
 * with the number, then closes them run by run until none are left, and says how many it closed. For admins.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { ConfirmDialog } from '@/components/content/actions';
import { secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import type { AiOutdatedRun } from '@/lib/api/admin';
import type { ActionResult } from '@/lib/api/errors';
import { logger } from '@/lib/logger-client';

/** A press goes on for this many runs at most; what is left then waits for another press */
export const RUNS_MAX = 40;

type State = { step: 'idle' | 'counting' | 'none' | 'failed' | 'notYet' } | { step: 'asking'; found: number; more: boolean } | { step: 'closing' | 'done' | 'stopped' | 'left'; closed: number };

export function CloseOutdated({ close }: { /** `apply` false only counts */ close: (apply: boolean) => Promise<ActionResult<AiOutdatedRun>> }) {
  const { t } = useLanguage();
  const router = useRouter();
  const [state, setState] = useState<State>({ step: 'idle' });

  const call = async (apply: boolean) => {
    const r = await close(apply).catch(() => null);
    if (r?.ok) return { data: r.data, status: 200 };
    logger.warn('[ai-moderation] Outdated flags', { apply, status: r?.status });
    return { data: null, status: r?.status ?? 0 };
  };

  const count = async () => {
    setState({ step: 'counting' });
    const { data, status } = await call(false);
    // An older admin-api does not know it
    if (!data) return setState({ step: status === 404 || status === 405 ? 'notYet' : 'failed' });
    setState(data.found ? { step: 'asking', found: data.found, more: data.more } : { step: 'none' });
  };

  const start = async () => {
    let closed = 0;
    let end: 'done' | 'stopped' | 'left' = 'left';
    for (let i = 0; i < RUNS_MAX; i++) {
      setState({ step: 'closing', closed });
      const { data } = await call(true);
      if (!data) {
        end = 'stopped';
        break;
      }
      closed += data.closed;
      if (!data.more || !data.closed) {
        end = 'done';
        break;
      }
    }
    setState({ step: end, closed });
    if (closed) router.refresh();
  };

  const working = state.step === 'counting' || state.step === 'closing';
  return (
    <div className="flex flex-wrap items-center gap-3" data-testid="ai-outdated">
      <button type="button" className={secondaryButtonClass} disabled={working} aria-busy={working || undefined} onClick={() => void count()} data-testid="ai-outdated-button">{t(state.step === 'counting' ? 'ai.outdated.counting' : 'ai.outdated.button')}</button>
      <span role="status" className="text-sm text-fg" data-testid="ai-outdated-status">
        {state.step === 'none' && t('ai.outdated.none')}
        {state.step === 'closing' && t('ai.outdated.closing', { count: state.closed })}
        {(state.step === 'done' || state.step === 'left' || (state.step === 'stopped' && state.closed > 0)) && t('ai.outdated.closed', { count: state.closed })}
        {state.step === 'left' && ` ${t('ai.outdated.left')}`}
      </span>
      {(state.step === 'failed' || state.step === 'stopped' || state.step === 'notYet') && (
        <span role="alert" className="text-sm text-danger-fg" data-testid="ai-outdated-error">{t(state.step === 'notYet' ? 'ai.outdated.notYet' : state.step === 'stopped' ? 'ai.outdated.stopped' : 'ai.outdated.failed')}</span>
      )}
      {state.step === 'asking' && (
        <ConfirmDialog
          open
          testId="ai-outdated"
          title={t(state.more ? 'ai.outdated.titleMore' : 'ai.outdated.title', { count: state.found })}
          body={t('ai.outdated.body')}
          bullets={[t('ai.outdated.stay'), t('ai.outdated.children'), ...(state.more ? [t('ai.outdated.all')] : [])]}
          confirmLabel={t(state.more ? 'ai.outdated.confirmAll' : 'ai.outdated.confirm')}
          filledConfirm
          onCancel={() => setState({ step: 'idle' })}
          onConfirm={() => void start()}
        />
      )}
    </div>
  );
}
