'use client';

/**
 * What a reviewer can do with one checked item, on its row: say whether the AI is right, hide it or show it again, or
 * say what the AI missed in a text it let through. "The AI is wrong" about something the AI hid asks whether to show it
 * again, in the same step. The calls are props (RowActionsApi passes them), so this renders and tests without the API client.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { AiMissedCategory, AiQueueItem } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { smallButtonClass } from '@/components/content/parts';
import { needsPerson } from '@/lib/moderation/results';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';
import { MissedPicker } from './MissedPicker';

type Outcome = Promise<{ ok: boolean; status?: number }>;
type RowItem = Pick<AiQueueItem, 'id' | 'subjectLabel' | 'state' | 'reviewStatus' | 'handled' | 'canHide' | 'hiddenBy' | 'missedCategory'>;
type RowAction = 'agree' | 'disagree' | 'seen' | 'hide' | 'restore' | 'missed';

export interface RowCalls {
  review: (id: string, verdict: 'agree' | 'disagree', restore?: boolean) => Outcome;
  setHidden: (id: string, hidden: boolean) => Outcome;
  markMissed: (id: string, category: AiMissedCategory) => Outcome;
}

/** The buttons a row has; on what passed, only that the AI missed something. */
export function rowActionsOf(item: Omit<RowItem, 'id' | 'subjectLabel' | 'hiddenBy'>): RowAction[] {
  if (item.state === 'passed') return item.missedCategory ? [] : ['missed'];
  const waits = needsPerson(item);
  const verdict: RowAction[] = !waits ? [] : item.state === 'not_checked' ? ['seen'] : ['agree', 'disagree'];
  const visibility: RowAction[] = !item.canHide || (item.state === 'not_checked' && !waits) ? [] : [item.state === 'hidden' ? 'restore' : 'hide'];
  return [...verdict, ...visibility];
}

export function RowActions({ item, review, setHidden, markMissed }: { item: RowItem } & RowCalls) {
  const router = useRouter();
  const { t } = useLanguage();
  const [busy, setBusy] = useState<RowAction | null>(null);
  const [asking, setAsking] = useState<'wrong' | 'missed' | null>(null);
  const [state, setState] = useState<'idle' | 'done' | 'failed' | 'notRestored'>('idle');
  const actions = rowActionsOf(item);
  if (!actions.length) return null;

  async function run(action: RowAction, call: () => Outcome, failed: 'failed' | 'notRestored' = 'failed') {
    setBusy(action);
    setState('idle');
    try {
      const result = await call();
      if (!result.ok) logger.warn('[ai-moderation] Row action failed', { id: item.id, action, status: result.status });
      setState(result.ok ? 'done' : failed);
      if (result.ok) {
        setAsking(null);
        router.refresh();
      }
    } catch (e) {
      reportError(e, { shown: true, extra: { id: item.id, action } });
      setState('failed');
    } finally {
      setBusy(null);
    }
  }

  function press(action: RowAction) {
    setState('idle');
    if (action === 'missed') return setAsking('missed');
    // Taking the item off the list must not leave a wrong hide behind unnoticed
    if (action === 'disagree' && item.state === 'hidden' && item.hiddenBy === 'ai' && item.canHide) return setAsking('wrong');
    if (action === 'hide' || action === 'restore') return void run(action, () => setHidden(item.id, action === 'hide'));
    void run(action, () => review(item.id, action === 'disagree' ? 'disagree' : 'agree'));
  }

  const about = (item.subjectLabel ?? t('ai.noText')).slice(0, 80);
  const button = (action: string, label: string, onClick: () => void, working = false) => (
    <button
      key={action}
      type="button"
      className={`${smallButtonClass} max-md:min-h-11 max-md:grow max-md:basis-[calc(50%-0.25rem)]`}
      disabled={busy !== null}
      aria-busy={working}
      aria-label={t('ai.row.about', { action: label, text: about })}
      onClick={onClick}
      data-testid={`ai-row-${action}`}
    >
      {working ? t('ai.working') : label}
    </button>
  );

  return (
    <span className="flex flex-col gap-1">
      {asking === null && <span className="flex flex-wrap gap-2">{actions.map((action) => button(action, t(`ai.row.${action}` as MessageKey), () => press(action), busy === action))}</span>}
      {asking === 'wrong' && (
        <span className="flex flex-col gap-2 rounded border border-border p-3" role="group" aria-label={t('ai.wrongHidden')} data-testid="ai-row-wrong">
          <span className="text-fg">{t('ai.wrongHidden')}</span>
          <span className="flex flex-wrap gap-2">
            {button('wrong-restore', t('ai.wrongRestore'), () => void run('disagree', () => review(item.id, 'disagree', true), 'notRestored'), busy !== null)}
            {button('wrong-keep', t('ai.wrongKeep'), () => void run('disagree', () => review(item.id, 'disagree')))}
            {button('wrong-cancel', t('common.cancel'), () => setAsking(null))}
          </span>
        </span>
      )}
      {asking === 'missed' && <MissedPicker busy={busy !== null} onSave={(category) => void run('missed', () => markMissed(item.id, category))} onCancel={() => setAsking(null)} />}
      {state === 'done' && <span role="status" className="text-sm text-fg-muted">{t('ai.row.done')}</span>}
      {(state === 'failed' || state === 'notRestored') && <span role="alert" className="text-sm text-danger-fg">{t(state === 'failed' ? 'ai.actionFailed' : 'ai.restoreFailed')}</span>}
    </span>
  );
}
