import { getAdminSession } from '@/lib/auth';
import { canManagePlatformSettings, canModerate } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { ErrorAlert } from '@/components/ui';
import { ReleaseNotes } from './ReleaseNotes';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const { t } = await getI18n();
  const session = await getAdminSession();
  if (!canModerate(session?.user.role)) return <ErrorAlert>{t('appConfig.noAccess')}</ErrorAlert>;
  return <ReleaseNotes canManage={canManagePlatformSettings(session?.user.role)} />;
}
