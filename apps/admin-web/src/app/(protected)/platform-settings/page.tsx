import {
  getCollaboratorLimit,
  getCommunityUploadLimits,
  getDownloadRateLimitHistory,
  getDownloadRateLimitSettings,
  getEdgeRateLimits,
  getPlatformLimitsHistory,
  saveCollaboratorLimit,
  saveCommunityUploadLimits,
  saveDownloadRateLimitSettings,
  saveEdgeRateLimits,
} from '@/lib/api/admin';
import { getAdminSession } from '@/lib/auth';
import { canManagePlatformSettings } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { redirectOldAnchor, requireTab } from '@/lib/area-access';
import { AreaAnchorRedirect, SettingsPage } from '@/components/settings';
import { ErrorAlert } from '@/components/ui';
import { DownloadRateLimitSetting } from './DownloadRateLimitSetting';
import { CollaboratorLimitSetting, CommunityUploadsSetting, RateLimitsSetting } from './PlatformLimitsSetting';
import { readOr } from './settled';

export const dynamic = 'force-dynamic';

const AREA = '/platform-settings';

/**
 * Platform settings › Limits, the area's own page: downloads per viewer, per-minute request limits (super admins
 * change those), community upload sizes and collaborators on a video. A link to a card that moved to another tab is sent there.
 */
export default async function PlatformLimitsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await redirectOldAnchor(AREA, searchParams);
  if (!(await requireTab('/platform-settings', 'limits'))) return null;
  const { t } = await getI18n();
  const canEdit = canManagePlatformSettings((await getAdminSession())?.user.role);
  const [downloads, downloadsHistory, rates, ratesHistory, uploads, uploadsHistory, collaborators, collaboratorsHistory] = await Promise.all([
    readOr('the download rate limit', getDownloadRateLimitSettings()),
    readOr('the download rate limit history', getDownloadRateLimitHistory()),
    readOr('the rate limits', getEdgeRateLimits()),
    readOr('the rate limits history', getPlatformLimitsHistory('rate-limits')),
    readOr('the community upload sizes', getCommunityUploadLimits()),
    readOr('the community upload sizes history', getPlatformLimitsHistory('community-uploads')),
    readOr('the collaborator limit', getCollaboratorLimit()),
    readOr('the collaborator limit history', getPlatformLimitsHistory('collaborators')),
  ]);
  return (
    <>
      <AreaAnchorRedirect area={AREA} />
      <SettingsPage tab="limits" canSave={(canEdit && !!downloads) || !!rates?.canEdit || !!uploads?.canEdit || !!collaborators?.canEdit}>
        {downloads ? (
          <DownloadRateLimitSetting settings={downloads} history={downloadsHistory?.entries ?? []} canEdit={canEdit} save={saveDownloadRateLimitSettings} />
        ) : (
          <ErrorAlert testId="download-rate-limit-error">{t('platformSettings.downloadRateLimitLoadFailed')}</ErrorAlert>
        )}
        {rates ? (
          <RateLimitsSetting view={rates} history={ratesHistory?.entries ?? []} save={saveEdgeRateLimits} />
        ) : (
          <ErrorAlert testId="rate-limits-error">{t('platformSettings.rateLimitsLoadFailed')}</ErrorAlert>
        )}
        {uploads ? (
          <CommunityUploadsSetting view={uploads} history={uploadsHistory?.entries ?? []} save={saveCommunityUploadLimits} />
        ) : (
          <ErrorAlert testId="community-uploads-error">{t('platformSettings.communityUploadsLoadFailed')}</ErrorAlert>
        )}
        {collaborators ? (
          <CollaboratorLimitSetting view={collaborators} history={collaboratorsHistory?.entries ?? []} save={saveCollaboratorLimit} />
        ) : (
          <ErrorAlert testId="collaborators-error">{t('platformSettings.collaboratorLimitLoadFailed')}</ErrorAlert>
        )}
      </SettingsPage>
    </>
  );
}
