'use client';

/**
 * What a reviewer can do with one checked item, on its row: say whether the flag is right or wrong, change that or take
 * it back, hide it or show it again, or say what the AI missed in a text it let through. "Wrong" about something the AI
 * hid asks whether to show it again, in the same step. The calls are props (RowActionsApi passes them), so this renders and tests without the API client.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { AiMissedCategory, AiQueueItem, ReviewFlagAnswer } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { smallButtonClass } from '@/components/content/parts';
import { needsPerson } from '@/lib/moderation/results';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { AdminClientError } from '@/lib/list/api-client';
import { answerOf, answersChange, type AiEvidence } from '@/lib/moderation/evidence';
import { FlagAnswerButtons } from '../review/[id]/FlagAnswerButtons';
import { MissedPicker } from './MissedPicker';

type Outcome = Promise<{ ok: boolean; status?: number; data?: unknown }>;
type Verdict = 'agree' | 'disagree' | null;
const verdictOf = (answer: ReviewFlagAnswer | null): Verdict => answer && (answer === 'right' ? 'agree' : 'disagree');
type RowItem = Pick<AiQueueItem, 'id' | 'subjectLabel' | 'state' | 'reviewStatus' | 'handled' | 'canHide' | 'hiddenBy' | 'missedCategory'> & AiEvidence;
type RowAction = 'agree' | 'disagree' | 'seen' | 'hide' | 'restore' | 'missed';

export interface RowCalls {
  /** `null` takes the answer back */
  review: (id: string, verdict: Verdict, restore?: boolean) => Outcome;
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

export function RowActions({ item, viewerId = null, review, setHidden, markMissed }: { item: RowItem; viewerId?: string | null } & RowCalls) {
  const router = useRouter();
  const { t } = useLanguage();
  const [busy, setBusy] = useState<RowAction | null>(null);
  const [asking, setAsking] = useState<'wrong' | 'missed' | null>(null);
  const [state, setState] = useState<'idle' | 'done' | 'failed' | 'notRestored'>('idle');
  const { run: runUndoable } = useUndoableAction();
  const actions = rowActionsOf(item);
  const given = answerOf(item, viewerId);
  // An older admin-api takes one answer, while the item waits
  const changes = answersChange(item);
  const asks = actions.includes('agree') || (changes && !!given);
  const others = actions.filter((a) => a !== 'agree' && a !== 'disagree');
  if (!asks && !others.length) return null;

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

  /** Says it, and offers Undo where an answer can be taken back: the row may leave the list at once. */
  function say(answer: ReviewFlagAnswer | null, restore?: boolean) {
    const send = async (verdict: Verdict, show?: boolean) => {
      const r = await review(item.id, verdict, show);
      if (!r.ok) throw new AdminClientError('review', r.status ?? 0);
      return (r.data as { stays?: 'shown' | 'hidden' | null } | undefined)?.stays ?? null;
    };
    const takenBack = (stays: 'shown' | 'hidden' | null) => (stays ? t(`ai.stays.${stays}`) : t('review.answer.allWrongUndone'));
    const call = async () => {
      if (!changes) return review(item.id, verdictOf(answer), restore);
      try {
        await runUndoable({
          action: () => send(verdictOf(answer), restore),
          undo: async () => {
            const stays = await send(verdictOf(given?.answer ?? null));
            router.refresh();
            return stays;
          },
          message: (stays) => (answer ? t(`ai.marked.${answer}`) : takenBack(stays)),
          undoneMessage: (stays) => (given ? t(`ai.marked.${given.answer}`) : takenBack(stays)),
        });
        return { ok: true };
      } catch (error) {
        if (error instanceof AdminClientError) return { ok: false, status: error.status };
        throw error;
      }
    };
    void run(answer === 'right' ? 'agree' : 'disagree', call, restore ? 'notRestored' : 'failed');
  }

  function answered(answer: ReviewFlagAnswer | null) {
    setState('idle');
    // Taking the item off the list must not leave a wrong hide behind unnoticed
    if (answer === 'wrong' && item.state === 'hidden' && item.hiddenBy === 'ai' && item.canHide) return setAsking('wrong');
    say(answer);
  }

  function press(action: RowAction) {
    setState('idle');
    if (action === 'missed') return setAsking('missed');
    if (action === 'hide' || action === 'restore') return void run(action, () => setHidden(item.id, action === 'hide'));
    void run(action, () => review(item.id, 'agree'));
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
    <div className="flex flex-col gap-2">
      {asks && asking === null && (
        <FlagAnswerButtons compact answer={given} earlier={null} busy={busy === 'agree' || busy === 'disagree'} failed={false} onAnswer={answered} about={about} testIds={{ right: 'ai-row-agree', wrong: 'ai-row-disagree' }} />
      )}
      {asking === null && others.length > 0 && <span className="flex flex-wrap gap-2">{others.map((action) => button(action, t(`ai.row.${action}` as MessageKey), () => press(action), busy === action))}</span>}
      {asking === 'wrong' && (
        <span className="flex flex-col gap-2 rounded border border-border p-3" role="group" aria-label={t('ai.wrongHidden')} data-testid="ai-row-wrong">
          <span className="text-fg">{t('ai.wrongHidden')}</span>
          <span className="flex flex-wrap gap-2">
            {button('wrong-restore', t('ai.wrongRestore'), () => say('wrong', true), busy !== null)}
            {button('wrong-keep', t('ai.wrongKeep'), () => say('wrong'))}
            {button('wrong-cancel', t('common.cancel'), () => setAsking(null))}
          </span>
        </span>
      )}
      {asking === 'missed' && <MissedPicker busy={busy !== null} onSave={(category) => void run('missed', () => markMissed(item.id, category))} onCancel={() => setAsking(null)} />}
      {state === 'done' && <span role="status" className="text-sm text-fg-muted">{t('ai.row.done')}</span>}
      {(state === 'failed' || state === 'notRestored') && <span role="alert" className="text-sm text-danger-fg">{t(state === 'failed' ? 'ai.actionFailed' : 'ai.restoreFailed')}</span>}
    </div>
  );
}
