'use client';

import { useId } from 'react';
import type { CommentApprovalView } from '@al-ummah/shared-types';
import type { ActionResult } from '@/lib/api/errors';
import { useLanguage } from '@/i18n/I18nProvider';
import { cardClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { RelatedSettings, SETTING_SECTION_CLASS, SettingsForm, settingAnchorId, useDraft, useSettingsRefresh } from '@/components/settings';
import { HelpCard } from '@/components/help/HelpCard';
import { Footer, History, LastChanged, parseJson, useSaveState, type PlatformLimitsHistoryEntry } from '../../platform-settings/PlatformLimitsSetting';

/**
 * Site-wide comment approval: while on, every new comment and reply on every channel waits for that channel.
 * Applied when a comment is posted (api-videos, 30 s cache); no channel's own setting changes.
 */
export function CommentApprovalSetting({
  view,
  history,
  save: saveRequired,
}: {
  view: CommentApprovalView;
  history: PlatformLimitsHistoryEntry[];
  save: (required: boolean) => Promise<ActionResult<CommentApprovalView>>;
}) {
  const { t } = useLanguage();
  const refresh = useSettingsRefresh();
  const ids = useId();
  const canEdit = view.canEdit === true;
  const [required, setRequired] = useDraft('comment-approval', 'required', view.required);
  const { busy, setBusy, error, setError, notice, setNotice } = useSaveState();

  const format = (entry: PlatformLimitsHistoryEntry) => {
    const side = (raw: string | null) => {
      const value = parseJson(raw)?.required;
      return typeof value === 'boolean' ? t(value ? 'comments.approvalOn' : 'comments.approvalOff') : '—';
    };
    return { from: side(entry.oldValue), to: side(entry.newValue) };
  };

  async function save(): Promise<boolean> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await saveRequired(required);
      if (!result.ok) {
        logger.warn('[comments] Comment approval save failed', { status: result.status });
        setError(result.status === 401 ? t('errors.notAuthenticated') : t('comments.approvalSaveFailed'));
        return false;
      }
      setNotice(t(required ? 'comments.approvalSavedOn' : 'comments.approvalSavedOff'));
      refresh();
      return true;
    } catch (e) {
      logger.error('[comments] Comment approval save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('comments.approvalSaveFailed'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <HelpCard
      help="comments.approval"
      id={settingAnchorId('comment-approval')}
      className={`${cardClass} ${SETTING_SECTION_CLASS} mb-6`}
      aria-labelledby={`${ids}-title`}
      data-testid="comment-approval-setting"
      data-required={view.required ? 'true' : 'false'}
    >
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg mb-4">
        {t('comments.approvalTitle')}
      </h2>
      <SettingsForm id="comment-approval" dirty={required !== view.required} busy={busy} canSave={canEdit} onSave={save}>
        <div data-setting="comment-approval.required" className="flex items-start gap-3">
          <input
            id={`${ids}-required`}
            type="checkbox"
            role="switch"
            checked={required}
            disabled={!canEdit || busy}
            onChange={(e) => {
              setRequired(e.target.checked);
              setError(null);
              setNotice(null);
            }}
            aria-describedby={`${ids}-hint`}
            className="mt-0.5 h-5 w-5 shrink-0 accent-accent"
            data-testid="comment-approval-required"
          />
          <div>
            <label htmlFor={`${ids}-required`} className="text-fg font-medium">
              {t('comments.approvalLabel')}
            </label>
            <p id={`${ids}-hint`} className="text-sm text-fg-muted mt-1">
              {t('comments.approvalHint')}
            </p>
          </div>
        </div>
        <LastChanged updatedAt={view.updatedAt} updatedBy={view.updatedBy} testId="comment-approval-last-changed" />
        <Footer canEdit={canEdit} readOnlyText={t('platformSettings.readOnly')} error={error} notice={notice} prefix="comment-approval" />
      </SettingsForm>
      <History entries={history} format={format} testId="comment-approval-history" />
      <RelatedSettings settingId="comment-approval" />
    </HelpCard>
  );
}
