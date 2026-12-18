import {
  getDownloadRateLimitHistory,
  getDownloadRateLimitSettings,
  getNotificationPlatformSettings,
  getQafSettings,
  saveQafSettings,
  getNotificationSettingsHistory,
  getYoutubeImportSettings,
  saveDownloadRateLimitSettings,
  saveYoutubeImportClientSecret,
  saveYoutubeImportSettings,
  getPlatformCredentials,
  replacePlatformCredential,
  testPlatformCredential,
  createPlatformCredential,
  getRetentionSettings,
  getRetentionHistory,
  saveRetentionSettings,
  getEdgeRateLimits,
  saveEdgeRateLimits,
  getCommunityUploadLimits,
  saveCommunityUploadLimits,
  getPlatformLimitsHistory,
  readRetentionPurges,
  startRetentionPurge,
  getAlertRecipients,
  getAlertRecipientsHistory,
  saveAlertRecipients,
} from '@/lib/api/admin';
import { getAdminSession } from '@/lib/auth';
import { canManageMedia, canManagePlatformSettings, canReadOps, isSuperAdmin } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { ErrorAlert } from '@/components/ui';
import { logger } from '@/lib/logger';
import { NotificationMenuSetting } from './NotificationMenuSetting';
import { DownloadRateLimitSetting } from './DownloadRateLimitSetting';
import { RetentionSetting } from './RetentionSetting';
import { CommunityUploadsSetting, RateLimitsSetting } from './PlatformLimitsSetting';
import { AlertRecipientsSetting } from './AlertRecipientsSetting';
import { QafSetting } from './QafSetting';
import { YoutubeImportSetting } from './YoutubeImportSetting';
import { featureStates, type FeatureStates } from '@/lib/features/states';
import { PlatformCredentialsSetting } from './PlatformCredentialsSetting';
import { HelpTips } from '@/components/help/HelpTips';
import { tipsFor } from '@/lib/help/content';

export const dynamic = 'force-dynamic';

/**
 * Platform settings: site-wide behaviour of the videos site and apps. Every admin role reads it;
 * changing needs settings:manage (admins and super admins), audited in admin-api.
 */
export default async function PlatformSettingsPage() {
  const { t, locale } = await getI18n();
  const session = await getAdminSession();
  // YouTube import (wiki AUN-YT-IMPORT): admin-api needs media:manage even to read it, so only those roles load it
  const showYoutube = canManageMedia(session?.user.role);
  const canEditPlatform = canManagePlatformSettings(session?.user.role);
  const showQaf = isSuperAdmin(session?.user.role);
  const showCredentials = showQaf;
  // Alert recipients: staff and operations addresses, read with ops:read like the other operations pages
  const showAlertRecipients = canReadOps(session?.user.role);
  const [[settingsResult, historyResult, downloadRateLimitResult, downloadRateLimitHistoryResult, youtubeResult, qafResult, credentialsResult, alertRecipientsResult, alertRecipientsHistoryResult], [rateLimitsResult, rateLimitsHistoryResult, communityResult, communityHistoryResult], features, [retentionResult, retentionHistoryResult, purgesResult]] = await Promise.all([
    Promise.allSettled([
      getNotificationPlatformSettings(),
      getNotificationSettingsHistory(),
      getDownloadRateLimitSettings(),
      getDownloadRateLimitHistory(),
      showYoutube ? getYoutubeImportSettings() : Promise.resolve(null),
      showQaf ? getQafSettings() : Promise.resolve(null),
      showCredentials ? getPlatformCredentials() : Promise.resolve(null),
      showAlertRecipients ? getAlertRecipients() : Promise.resolve(null),
      showAlertRecipients ? getAlertRecipientsHistory() : Promise.resolve({ entries: [] }),
    ]),
    Promise.allSettled([
      getEdgeRateLimits(),
      getPlatformLimitsHistory('rate-limits'),
      getCommunityUploadLimits(),
      getPlatformLimitsHistory('community-uploads'),
    ]),
    showYoutube ? featureStates() : Promise.resolve({} as FeatureStates),
    Promise.allSettled([getRetentionSettings(), getRetentionHistory(), readRetentionPurges()]),
  ]);
  if (retentionResult.status === 'rejected') {
    logger.error('[platform-settings] Could not load the retention settings', { error: String(retentionResult.reason) });
  }
  const retention = retentionResult.status === 'fulfilled' ? retentionResult.value : null;
  const retentionHistory = retentionHistoryResult.status === 'fulfilled' ? retentionHistoryResult.value.entries : [];
  // Purge now: the card still shows (and keeps reading) when the first read failed
  const purges = purgesResult.status === 'fulfilled' && purgesResult.value.ok ? purgesResult.value.data : null;
  if (purgesResult.status === 'rejected' || !purgesResult.value.ok) {
    logger.warn('[platform-settings] Could not load the purge runs', {
      status: purgesResult.status === 'fulfilled' && !purgesResult.value.ok ? purgesResult.value.status : undefined,
    });
  }
  if (credentialsResult.status === 'rejected') {
    logger.error('[platform-settings] Could not load the credentials', { error: String(credentialsResult.reason) });
  }
  const credentials = credentialsResult.status === 'fulfilled' ? credentialsResult.value : null;
  if (youtubeResult.status === 'rejected') {
    logger.error('[platform-settings] Could not load the YouTube import settings', { error: String(youtubeResult.reason) });
  }
  const youtube = youtubeResult.status === 'fulfilled' ? youtubeResult.value : null;
  if (settingsResult.status === 'rejected') {
    logger.error('[platform-settings] Could not load the notification settings', { error: String(settingsResult.reason) });
  }
  const settings = settingsResult.status === 'fulfilled' ? settingsResult.value : null;
  const history = historyResult.status === 'fulfilled' ? historyResult.value.entries : [];
  if (downloadRateLimitResult.status === 'rejected') {
    logger.error('[platform-settings] Could not load the download rate limit settings', {
      error: String(downloadRateLimitResult.reason),
    });
  }
  const downloadRateLimit = downloadRateLimitResult.status === 'fulfilled' ? downloadRateLimitResult.value : null;
  const downloadRateLimitHistory =
    downloadRateLimitHistoryResult.status === 'fulfilled' ? downloadRateLimitHistoryResult.value.entries : [];
  if (rateLimitsResult.status === 'rejected') {
    logger.error('[platform-settings] Could not load the rate limits', { error: String(rateLimitsResult.reason) });
  }
  if (communityResult.status === 'rejected') {
    logger.error('[platform-settings] Could not load the community upload sizes', { error: String(communityResult.reason) });
  }
  const rateLimits = rateLimitsResult.status === 'fulfilled' ? rateLimitsResult.value : null;
  const community = communityResult.status === 'fulfilled' ? communityResult.value : null;
  const rateLimitsHistory = rateLimitsHistoryResult.status === 'fulfilled' ? rateLimitsHistoryResult.value.entries : [];
  const communityHistory = communityHistoryResult.status === 'fulfilled' ? communityHistoryResult.value.entries : [];

  if (alertRecipientsResult.status === 'rejected') {
    logger.error('[platform-settings] Could not load the alert recipients', { error: String(alertRecipientsResult.reason) });
  }
  const alertRecipients = alertRecipientsResult.status === 'fulfilled' ? alertRecipientsResult.value : null;
  const alertRecipientsHistory = alertRecipientsHistoryResult.status === 'fulfilled' ? alertRecipientsHistoryResult.value.entries : [];

  return (
    <HelpTips tips={tipsFor(locale, 'platform-settings')}>
    <div>
      <div className="mb-6 max-w-3xl">
        <h1 className="text-3xl font-bold text-fg">{t('platformSettings.title')}</h1>
        <p className="text-fg-muted mt-1">{t('platformSettings.subtitle')}</p>
      </div>
      {settings ? (
        <NotificationMenuSetting settings={settings} history={history} canEdit={canEditPlatform} />
      ) : (
        <ErrorAlert testId="platform-settings-error">{t('platformSettings.loadFailed')}</ErrorAlert>
      )}
      {downloadRateLimit ? (
        <DownloadRateLimitSetting
          settings={downloadRateLimit}
          history={downloadRateLimitHistory}
          canEdit={canEditPlatform}
          save={saveDownloadRateLimitSettings}
        />
      ) : (
        <ErrorAlert testId="download-rate-limit-error">{t('platformSettings.downloadRateLimitLoadFailed')}</ErrorAlert>
      )}
      {retention ? (
        <RetentionSetting
          view={retention}
          history={retentionHistory}
          save={saveRetentionSettings}
          purges={{ initial: purges, canRun: isSuperAdmin(session?.user.role), read: readRetentionPurges, start: startRetentionPurge }}
        />
      ) : (
        <ErrorAlert testId="retention-load-error">{t('platformSettings.retentionLoadFailed')}</ErrorAlert>
      )}
      {rateLimits ? (
        <RateLimitsSetting view={rateLimits} history={rateLimitsHistory} save={saveEdgeRateLimits} />
      ) : (
        <ErrorAlert testId="rate-limits-error">{t('platformSettings.rateLimitsLoadFailed')}</ErrorAlert>
      )}
      {community ? (
        <CommunityUploadsSetting view={community} history={communityHistory} save={saveCommunityUploadLimits} />
      ) : (
        <ErrorAlert testId="community-uploads-error">{t('platformSettings.communityUploadsLoadFailed')}</ErrorAlert>
      )}
      {showAlertRecipients && (alertRecipients ? (
        <AlertRecipientsSetting view={alertRecipients} history={alertRecipientsHistory} save={saveAlertRecipients} />
      ) : (
        <ErrorAlert testId="alert-recipients-load-error">{t('alertRecipients.loadFailed')}</ErrorAlert>
      ))}
      {showQaf && (qafResult.status === 'fulfilled' && qafResult.value ? (
        <QafSetting initial={qafResult.value} save={saveQafSettings} />
      ) : (
        <ErrorAlert testId="qaf-settings-load-error">{t('qafSettings.loadFailed')}</ErrorAlert>
      ))}
      {showYoutube &&
        (youtube ? (
          <YoutubeImportSetting view={youtube} canEdit={canManageMedia(session?.user.role)} save={saveYoutubeImportSettings} saveSecret={saveYoutubeImportClientSecret} feature={features.youtubeImport} />
        ) : (
          <ErrorAlert testId="youtube-import-load-error">{t('youtubeImport.loadFailed')}</ErrorAlert>
        ))}
      {showCredentials &&
        (credentials ? (
          <PlatformCredentialsSetting views={credentials} replace={replacePlatformCredential} test={testPlatformCredential} create={createPlatformCredential} />
        ) : (
          <ErrorAlert testId="platform-credentials-load-error">{t('platformCredentials.loadFailed')}</ErrorAlert>
        ))}
    </div>
    </HelpTips>
  );
}
