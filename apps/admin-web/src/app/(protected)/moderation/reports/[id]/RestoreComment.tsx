'use client';

/** Shows a reported comment again that moderation hid, on a video or on a post, whether its report is open or closed. */
import type { restoreReportedComment } from '@/lib/api/admin';
import { ActionFeedback, useContentAction } from '@/components/content/actions';
import { HelpCard } from '@/components/help/HelpCard';
import { cardClass, primaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';

interface Props {
  commentId: string;
  /** Moderation hides it now */
  hidden: boolean;
  /** The server action it calls (a test passes its own) */
  restore: typeof restoreReportedComment;
}

export function RestoreComment({ commentId, hidden, restore }: Props) {
  const { t } = useLanguage();
  const { run, busy, error, message, setMessage } = useContentAction();
  const show = async () => {
    const done = await run('restore', () => restore(commentId));
    if (done) setMessage(t(!done.changed ? 'reportRestore.unchanged' : done.waiting ? 'reportRestore.waiting' : 'reportRestore.done'));
  };
  // Shown again, the card stays to say so
  if (!hidden && !message && !error) return null;
  return (
    <HelpCard help="moderation.report-restore" className={`${cardClass} mt-6`} aria-labelledby="report-restore-title" data-testid="report-restore">
      <h2 id="report-restore-title" className="mb-2 text-lg font-semibold text-fg">{t('reportRestore.title')}</h2>
      <ActionFeedback error={error} message={message} testId="report-restore-feedback" />
      {hidden && !message && (
        <>
          <p className="mb-4 text-sm text-fg-muted">{t('reportRestore.body')}</p>
          <button type="button" className={primaryButtonClass} disabled={!!busy} aria-busy={!!busy} onClick={() => void show()} data-testid="report-restore-button">
            {t('reportRestore.show')}
          </button>
        </>
      )}
    </HelpCard>
  );
}
