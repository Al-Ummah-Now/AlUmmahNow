import { getRetentionHistory, getRetentionSettings, readRetentionPurges, saveRetentionSettings, startRetentionPurge } from '@/lib/api/admin';
import { getAdminSession } from '@/lib/auth';
import { isSuperAdmin } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { SettingsPage } from '@/components/settings';
import { ErrorAlert } from '@/components/ui';
import { RetentionSetting } from '../RetentionSetting';
import { readOr } from '../settled';

export const dynamic = 'force-dynamic';

/** Platform settings › Retention: how long deleted items and error data are kept, and Purge now (above the Save). */
export default async function PlatformRetentionPage() {
  if (!(await requireTab('/platform-settings', 'retention'))) return null;
  const { t } = await getI18n();
  const session = await getAdminSession();
  const [retention, history, purges] = await Promise.all([
    readOr('the retention settings', getRetentionSettings()),
    readOr('the retention history', getRetentionHistory()),
    readOr('the purge runs', readRetentionPurges()),
  ]);
  if (!retention) return <ErrorAlert testId="retention-load-error">{t('platformSettings.retentionLoadFailed')}</ErrorAlert>;
  return (
    <SettingsPage tab="retention" canSave={retention.canEdit === true}>
      <RetentionSetting
        view={retention}
        history={history?.entries ?? []}
        save={saveRetentionSettings}
        // The purge cards still show (and keep reading) when the first read failed
        purges={{ initial: purges?.ok ? purges.data : null, canRun: isSuperAdmin(session?.user.role), read: readRetentionPurges, start: startRetentionPurge }}
      />
    </SettingsPage>
  );
}
