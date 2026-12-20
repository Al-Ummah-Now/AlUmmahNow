import { getAlertRecipients, getAlertRecipientsHistory, getNotificationPlatformSettings, getNotificationSettingsHistory, saveAlertRecipients } from '@/lib/api/admin';
import { getAdminSession } from '@/lib/auth';
import { canManagePlatformSettings, canReadOps } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { SettingsPage } from '@/components/settings';
import { ErrorAlert } from '@/components/ui';
import { AlertRecipientsSetting } from '../AlertRecipientsSetting';
import { NotificationMenuSetting } from '../NotificationMenuSetting';
import { readOr } from '../settled';

export const dynamic = 'force-dynamic';

/** Platform settings › Notifications & alerts: what opening the notification menu does, and who gets alert mail (staff addresses: ops:read). */
export default async function PlatformNotificationsPage() {
  if (!(await requireTab('/platform-settings', 'notifications'))) return null;
  const { t } = await getI18n();
  const role = (await getAdminSession())?.user.role;
  const canEdit = canManagePlatformSettings(role);
  const showRecipients = canReadOps(role);
  const [settings, history, recipients, recipientsHistory] = await Promise.all([
    readOr('the notification settings', getNotificationPlatformSettings()),
    readOr('the notification settings history', getNotificationSettingsHistory()),
    showRecipients ? readOr('the alert recipients', getAlertRecipients()) : null,
    showRecipients ? readOr('the alert recipients history', getAlertRecipientsHistory()) : null,
  ]);
  return (
    <SettingsPage tab="notifications" canSave={(canEdit && !!settings) || !!recipients?.canEdit}>
      {settings ? (
        <NotificationMenuSetting settings={settings} history={history?.entries ?? []} canEdit={canEdit} />
      ) : (
        <ErrorAlert testId="platform-settings-error">{t('platformSettings.loadFailed')}</ErrorAlert>
      )}
      {showRecipients &&
        (recipients ? (
          <AlertRecipientsSetting view={recipients} history={recipientsHistory?.entries ?? []} save={saveAlertRecipients} />
        ) : (
          <ErrorAlert testId="alert-recipients-load-error">{t('alertRecipients.loadFailed')}</ErrorAlert>
        ))}
    </SettingsPage>
  );
}
