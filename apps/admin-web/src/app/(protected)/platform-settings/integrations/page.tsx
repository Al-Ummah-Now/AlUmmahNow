import { getQafSettings, getYoutubeImportSettings, saveQafSettings, saveYoutubeImportClientSecret, saveYoutubeImportSettings } from '@/lib/api/admin';
import { getAdminSession } from '@/lib/auth';
import { canManageMedia, isSuperAdmin } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { featureStates } from '@/lib/features/states';
import { SettingsPage } from '@/components/settings';
import { ErrorAlert } from '@/components/ui';
import { QafSetting } from '../QafSetting';
import { YoutubeImportSetting } from '../YoutubeImportSetting';
import { readOr } from '../settled';

export const dynamic = 'force-dynamic';

/**
 * Platform settings › Integrations: moving a channel from YouTube (wiki AUN-YT-IMPORT; admin-api needs media:manage
 * even to read it, so only those roles have the tab) and Qaf's key and limits (super admins).
 */
export default async function PlatformIntegrationsPage() {
  if (!(await requireTab('/platform-settings', 'integrations'))) return null;
  const { t } = await getI18n();
  const role = (await getAdminSession())?.user.role;
  const showQaf = isSuperAdmin(role);
  const canEdit = canManageMedia(role);
  const [youtube, features, qaf] = await Promise.all([
    readOr('the YouTube import settings', getYoutubeImportSettings()),
    featureStates(),
    showQaf ? readOr('the Qaf settings', getQafSettings()) : null,
  ]);
  return (
    <SettingsPage tab="integrations" canSave={(canEdit && !!youtube) || !!qaf}>
      {youtube ? (
        <YoutubeImportSetting view={youtube} canEdit={canEdit} save={saveYoutubeImportSettings} saveSecret={saveYoutubeImportClientSecret} feature={features.youtubeImport} />
      ) : (
        <ErrorAlert testId="youtube-import-load-error">{t('youtubeImport.loadFailed')}</ErrorAlert>
      )}
      {showQaf &&
        (qaf ? <QafSetting initial={qaf} save={saveQafSettings} /> : <ErrorAlert testId="qaf-settings-load-error">{t('qafSettings.loadFailed')}</ErrorAlert>)}
    </SettingsPage>
  );
}
