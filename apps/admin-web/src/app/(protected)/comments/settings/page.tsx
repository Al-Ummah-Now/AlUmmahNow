import { getCommentApproval, getPlatformLimitsHistory, saveCommentApproval } from '@/lib/api/admin';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { SettingsPage } from '@/components/settings';
import { ErrorAlert } from '@/components/ui';
import { readOr } from '../../platform-settings/settled';
import { CommentsFrame } from '../frame';
import { CommentApprovalSetting } from './CommentApprovalSetting';

export const dynamic = 'force-dynamic';

/** Comments › Settings: whether every new comment waits for its channel. Every admin role reads it; settings:manage changes it (audited). */
export default async function CommentSettingsPage() {
  if (!(await requireTab('/comments', 'settings'))) return null;
  const { t, locale } = await getI18n();
  const [approval, history] = await Promise.all([
    readOr('the comment approval setting', getCommentApproval()),
    readOr('the comment approval history', getPlatformLimitsHistory('comment-approval')),
  ]);
  return (
    <CommentsFrame t={t} locale={locale}>
      <SettingsPage tab="settings" canSave={!!approval?.canEdit}>
        {approval ? (
          <CommentApprovalSetting view={approval} history={history?.entries ?? []} save={saveCommentApproval} />
        ) : (
          <ErrorAlert testId="comment-approval-error">{t('comments.approvalLoadFailed')}</ErrorAlert>
        )}
      </SettingsPage>
    </CommentsFrame>
  );
}
