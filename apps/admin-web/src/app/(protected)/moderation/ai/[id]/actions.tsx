'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { markAiMissed, reviewAiSignal, setAiSignalVisibility } from '@/lib/api/admin';
import { useLanguage } from '@/i18n/I18nProvider';
import { ErrorAlert, cardClass, fieldClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { translateDynamic } from '@/i18n/translate';
import { AnswerHint } from '../AnswerHint';
import { MissedPicker } from '../MissedPicker';

import { HelpCard } from '@/components/help/HelpCard';
interface SignalActionsProps {
  signalId: string;
  /** What a person can say about it: the AI was right or not, that they looked at what was not checked, or nothing (it passed) */
  verdict: 'agree' | 'seen' | 'none';
  /** It still waits for a person */
  waits: boolean;
  canHide: boolean;
  /** Hiding does not work for this kind of item at all (a title, a post) */
  cannotHideType: boolean;
  hidden: boolean;
  /** The AI hid it, not a person */
  hiddenByAi: boolean;
  /** The check found nothing: a person can say what it missed */
  passed: boolean;
  missedCategory: string | null;
  category: string | null;
}

export function SignalActions({ signalId, verdict, waits, canHide, cannotHideType, hidden, hiddenByAi, passed, missedCategory, category }: SignalActionsProps) {
  const router = useRouter();
  const { t } = useLanguage();
  const noteId = useId();
  const headingId = useId();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // "The AI is wrong" about something the AI hid: whether to show it again is asked in the same step
  const [askRestore, setAskRestore] = useState(false);

  async function run(label: string, action: () => Promise<{ ok: boolean; status?: number }>, failed: 'ai.actionFailed' | 'ai.restoreFailed' = 'ai.actionFailed') {
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      if (!result.ok) {
        logger.warn('[ai-moderation] Action failed', { signalId, label, status: result.status });
        setError(result.status === 401 ? t('errors.notAuthenticated') : t(failed));
        return;
      }
      setAskRestore(false);
      router.refresh();
    } catch (e) {
      logger.error('[ai-moderation] Action request failed', { signalId, label, error: e instanceof Error ? e.message : String(e) });
      setError(t('ai.actionFailed'));
    } finally {
      setBusy(false);
    }
  }

  const trimmed = note.trim() || undefined;

  return (
    <HelpCard help="moderation.ai-review" className={`${cardClass} h-fit space-y-4`} aria-labelledby={headingId} data-testid="ai-actions">
      <h2 id={headingId} className="text-lg font-semibold text-fg">{t('ai.reviewTitle')}</h2>
      {error && <ErrorAlert testId="ai-action-error">{error}</ErrorAlert>}

      {waits ? <p className="text-fg-muted" data-testid="ai-waiting-hint">{t('ai.detail.waitingHint')}</p> : <p className="text-fg-muted" data-testid="ai-nothing-to-do">{t('ai.detail.nothingToDo')}</p>}

      {(verdict !== 'none' || canHide || (passed && !missedCategory)) && (
        <div>
          <label htmlFor={noteId} className="block text-fg-muted text-sm mb-2">{t('ai.noteLabel')}</label>
          <textarea id={noteId} value={note} onChange={(e) => setNote(e.target.value)} dir="auto" rows={2} maxLength={500} className={`${fieldClass} w-full`} />
        </div>
      )}

      {verdict !== 'none' && (
        <div className="flex flex-col gap-2">
          <button type="button" data-testid="ai-agree" disabled={busy} aria-busy={busy} className={askRestore ? secondaryButtonClass : primaryButtonClass} onClick={() => run('agree', () => reviewAiSignal(signalId, 'agree', trimmed))}>
            {busy ? t('ai.working') : t(verdict === 'seen' ? 'ai.detail.seen' : 'ai.agree')}
          </button>
          {verdict === 'agree' && (
            <button type="button" data-testid="ai-disagree" disabled={busy} className={secondaryButtonClass} aria-expanded={canHide && hidden && hiddenByAi ? askRestore : undefined} onClick={() => (canHide && hidden && hiddenByAi ? setAskRestore((v) => !v) : void run('disagree', () => reviewAiSignal(signalId, 'disagree', trimmed)))}>
              {t('ai.disagree')}
            </button>
          )}
          {askRestore && (
            <div className="space-y-2 rounded border border-border p-3" role="group" aria-label={t('ai.wrongHidden')} data-testid="ai-wrong">
              <p className="text-fg">{t('ai.wrongHidden')}</p>
              <button type="button" data-testid="ai-wrong-restore" disabled={busy} className={`${primaryButtonClass} w-full`} onClick={() => run('disagree', () => reviewAiSignal(signalId, 'disagree', trimmed, true), 'ai.restoreFailed')}>{t('ai.wrongRestore')}</button>
              <button type="button" data-testid="ai-wrong-keep" disabled={busy} className={`${secondaryButtonClass} w-full`} onClick={() => run('disagree', () => reviewAiSignal(signalId, 'disagree', trimmed))}>{t('ai.wrongKeep')}</button>
            </div>
          )}
          {verdict === 'agree' && <AnswerHint category={category} t={t} />}
        </div>
      )}

      {passed && missedCategory && (
        <div className="space-y-2" data-testid="ai-missed">
          <p className="text-fg">{t('ai.missed.marked', { reason: translateDynamic(t, 'aiCategory', missedCategory) })}</p>
          <button type="button" data-testid="ai-missed-undo" disabled={busy} className={`${secondaryButtonClass} w-full`} onClick={() => run('missed_undone', () => markAiMissed(signalId, null))}>{t('ai.missed.undo')}</button>
        </div>
      )}
      {passed && !missedCategory && (
        <details data-testid="ai-missed-open" data-help-exempt="a closed part of the card, which has its own help">
          <summary className="cursor-pointer rounded font-medium text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus">{t('ai.row.missed')}</summary>
          <div className="mt-2"><MissedPicker busy={busy} onSave={(c) => void run('missed', () => markAiMissed(signalId, c, trimmed))} /></div>
        </details>
      )}

      {/* While the question above is open, it is the one place to show the item again */}
      {(canHide || cannotHideType) && !askRestore && (
        <div className="border-t border-border pt-4">
          {canHide ? (
            <>
              <button
                type="button"
                data-testid={hidden ? 'ai-restore' : 'ai-hide'}
                disabled={busy}
                className={`${secondaryButtonClass} w-full`}
                onClick={() => run(hidden ? 'restore' : 'hide', () => setAiSignalVisibility(signalId, !hidden, trimmed))}
              >
                {hidden ? t('ai.restore') : t('ai.hide')}
              </button>
              <p className="text-xs text-fg-subtle mt-2">{t('ai.hideHint')}</p>
            </>
          ) : (
            <p className="text-sm text-fg-muted">{t('ai.hideUnsupported')}</p>
          )}
        </div>
      )}
    </HelpCard>
  );
}
