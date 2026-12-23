'use client';

/**
 * What a reviewer can do with one checked item, on its row: say whether the AI was right, hide it or show it again.
 * The calls are props (RowActionsApi passes them), so this renders and tests without the API client.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { AiQueueItem } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { smallButtonClass } from '@/components/content/parts';
import { needsPerson } from '@/lib/moderation/results';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';

type Outcome = Promise<{ ok: boolean; status?: number }>;
type RowItem = Pick<AiQueueItem, 'id' | 'subjectLabel' | 'state' | 'reviewStatus' | 'handled' | 'canHide'>;
type RowAction = 'agree' | 'disagree' | 'seen' | 'hide' | 'restore';

/** The buttons a row has; none on what passed. */
export function rowActionsOf(item: Omit<RowItem, 'id' | 'subjectLabel'>): RowAction[] {
  if (item.state === 'passed') return [];
  const waits = needsPerson(item);
  const verdict: RowAction[] = !waits ? [] : item.state === 'not_checked' ? ['seen'] : ['agree', 'disagree'];
  const visibility: RowAction[] = !item.canHide || (item.state === 'not_checked' && !waits) ? [] : [item.state === 'hidden' ? 'restore' : 'hide'];
  return [...verdict, ...visibility];
}

export function RowActions({ item, review, setHidden }: { item: RowItem; review: (id: string, verdict: 'agree' | 'disagree') => Outcome; setHidden: (id: string, hidden: boolean) => Outcome }) {
  const router = useRouter();
  const { t } = useLanguage();
  const [busy, setBusy] = useState<RowAction | null>(null);
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  const actions = rowActionsOf(item);
  if (!actions.length) return null;

  async function run(action: RowAction) {
    setBusy(action);
    setState('idle');
    try {
      const result = await (action === 'hide' || action === 'restore' ? setHidden(item.id, action === 'hide') : review(item.id, action === 'disagree' ? 'disagree' : 'agree'));
      if (!result.ok) logger.warn('[ai-moderation] Row action failed', { id: item.id, action, status: result.status });
      setState(result.ok ? 'done' : 'failed');
      if (result.ok) router.refresh();
    } catch (e) {
      reportError(e, { shown: true, extra: { id: item.id, action } });
      setState('failed');
    } finally {
      setBusy(null);
    }
  }

  const about = (item.subjectLabel ?? t('ai.noText')).slice(0, 80);
  return (
    <span className="flex flex-col gap-1">
      <span className="flex flex-wrap gap-2">
        {actions.map((action) => {
          const label = t(`ai.row.${action}` as MessageKey);
          return (
            <button
              key={action}
              type="button"
              className={`${smallButtonClass} max-md:min-h-11 max-md:flex-1`}
              disabled={busy !== null}
              aria-busy={busy === action}
              aria-label={t('ai.row.about', { action: label, text: about })}
              onClick={() => run(action)}
              data-testid={`ai-row-${action}`}
            >
              {busy === action ? t('ai.working') : label}
            </button>
          );
        })}
      </span>
      {state === 'done' && <span role="status" className="text-xs text-fg-muted">{t('ai.row.done')}</span>}
      {state === 'failed' && <span role="alert" className="text-xs text-danger-fg">{t('ai.actionFailed')}</span>}
    </span>
  );
}
