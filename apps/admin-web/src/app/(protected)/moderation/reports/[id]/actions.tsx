'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { takeAction } from '@/lib/api/admin';
import { AD_LIMITS, type ModerationAction, type ReportableEntityType, type ReportOutcomeOption } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { ErrorAlert, cardClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';

import { actionDescription, actionErrorKey, actionLabel, outcomeReasonKey, type DecidableAd } from './outcomes';

import { HelpCard } from '@/components/help/HelpCard';
import { returnTo } from '@/lib/list/return-trail';
interface ReportActionsProps {
  reportId: string;
  entityType: ReportableEntityType;
  /** What this admin may decide about the item, from the server; an outcome it does not name is not offered */
  outcomes: ReportOutcomeOption[];
  /** The reported ad; null when there is none, or it can't be read */
  ad?: DecidableAd | null;
  /** The server action it calls (a test passes its own) */
  act: typeof takeAction;
}

const actionOptions: {
  value: ModerationAction;
  label: MessageKey;
  description: MessageKey;
  color: string;
}[] = [
  {
    value: 'warning',
    label: 'actions.warningLabel',
    description: 'actions.warningDescription',
    color: 'bg-btn-warning hover:bg-btn-warning-hover',
  },
  {
    value: 'removed',
    label: 'actions.removedLabel',
    description: 'actions.removedDescription',
    color: 'bg-btn-removed hover:bg-btn-removed-hover',
  },
  {
    value: 'banned',
    label: 'actions.bannedLabel',
    description: 'actions.bannedDescription',
    color: 'bg-btn-banned hover:bg-btn-banned-hover',
  },
  {
    value: 'deleted',
    label: 'actions.deletedLabel',
    description: 'actions.deletedDescription',
    color: 'bg-btn-banned hover:bg-btn-banned-hover',
  },
  {
    value: 'dismissed',
    label: 'actions.dismissedLabel',
    description: 'actions.dismissedDescription',
    color: 'bg-btn-dismissed hover:bg-btn-dismissed-hover',
  },
];

export function ReportActions({ reportId, entityType, outcomes, ad, act }: ReportActionsProps) {
  const router = useRouter();
  const { t } = useLanguage();
  const notesId = useId();
  const groupLabelId = useId();
  const [selectedAction, setSelectedAction] = useState<ModerationAction | null>(null);
  const [notes, setNotes] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The note of an ad's decision is the reason of its stop
  const noteMax = entityType === 'ad' ? AD_LIMITS.reason : undefined;
  const numbers = { reported: ad?.revision ?? 0, showing: ad?.showing ?? 0, waiting: ad?.waiting ?? 0 };
  const selected = actionOptions.find((a) => a.value === selectedAction);

  const handleSubmit = async () => {
    if (!selectedAction) return;

    setLoading(true);
    setError(null);

    let result: Awaited<ReturnType<typeof takeAction>>;
    try {
      result = await act(reportId, {
        action: selectedAction,
        notes: notes.trim() || undefined,
      });
    } catch (e) {
      // The server action request itself failed (network error, 5xx)
      logger.error('[moderation] Action request failed', {
        reportId,
        action: selectedAction,
        error: e instanceof Error ? e.message : String(e),
      });
      result = { ok: false, status: 0, error: 'request failed' };
    }

    if (!result.ok) {
      logger.warn('[moderation] Action failed', { reportId, action: selectedAction, status: result.status });
      setError(
        t(actionErrorKey(result.status, result.code), { max: AD_LIMITS.reason }),
      );
      setLoading(false);
      return;
    }

    // No router.refresh() here: dispatching a refresh right after push
    // re-renders the current (report) URL and cancels the navigation, which
    // left the button stuck on "Processing...". /moderation is dynamic, so
    // the push already fetches fresh data.
    router.push(returnTo('/moderation'));
  };

  return (
    <HelpCard help="moderation.report-actions" className={cardClass} aria-labelledby={groupLabelId} data-testid="report-actions">
      <h2 id={groupLabelId} className="text-lg font-semibold text-fg mb-4">
        {t('actions.title')}
      </h2>

      {error && <ErrorAlert testId="action-error">{error}</ErrorAlert>}

      <div className="space-y-3 mb-6" role="group" aria-label={t('actions.choose')}>
        {actionOptions.map((option) => {
          const reason = outcomes.find((o) => o.action === option.value)?.reason ?? null;
          return (
            <button
              key={option.value}
              type="button"
              data-action={option.value}
              data-reason={reason ?? undefined}
              aria-pressed={selectedAction === option.value}
              disabled={reason !== null}
              onClick={() => setSelectedAction(option.value)}
              className={`w-full text-start p-3 rounded border-2 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                reason
                  ? 'border-border border-dashed cursor-not-allowed'
                  : selectedAction === option.value
                    ? 'border-focus bg-surface-hover'
                    : 'border-border hover:bg-surface-hover'
              }`}
            >
              <span className={`font-medium ${reason ? 'text-fg-muted' : 'text-fg'}`}>{t(actionLabel(entityType, option.value) ?? option.label)}</span>
              <span className="block text-sm text-fg-muted">{t(reason ? outcomeReasonKey(reason) : actionDescription(entityType, option.value, ad) ?? option.description, numbers)}</span>
            </button>
          );
        })}
      </div>

      <div className="mb-6">
        <label htmlFor={notesId} className="block text-fg-muted text-sm mb-2">
          {t('actions.notesLabel')}
        </label>
        <textarea
          id={notesId}
          value={notes}
          maxLength={noteMax}
          onChange={(e) => setNotes(e.target.value)}
          dir="auto"
          className="w-full bg-surface-2 border border-border rounded p-3 text-fg resize-none focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          rows={3}
          placeholder={t('actions.notesPlaceholder')}
        />
      </div>

      <button
        type="button"
        data-testid="confirm-action"
        onClick={handleSubmit}
        disabled={!selectedAction || loading}
        aria-busy={loading}
        className={`w-full py-3 rounded font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-focus ${
          selected && !loading ? `${selected.color} text-white` : 'bg-surface-hover text-fg-muted cursor-not-allowed'
        }`}
      >
        {loading
          ? t('actions.processing')
          : selected
            ? t('actions.confirm', { action: t(actionLabel(entityType, selected.value) ?? selected.label) })
            : t('actions.selectAction')}
      </button>
    </HelpCard>
  );
}
