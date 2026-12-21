import { createPlatformCredential, getPlatformCredentials, replacePlatformCredential, testPlatformCredential } from '@/lib/api/admin';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { ErrorAlert } from '@/components/ui';
import { PlatformCredentialsSetting } from '../PlatformCredentialsSetting';
import { readOr } from '../settled';

export const dynamic = 'force-dynamic';

/** Platform settings › Credentials (super admins): the platform's sealed keys, each replaced, tested or created on its own card. No page Save. */
export default async function PlatformCredentialsPage() {
  if (!(await requireTab('/platform-settings', 'credentials'))) return null;
  const { t } = await getI18n();
  const credentials = await readOr('the credentials', getPlatformCredentials());
  if (!credentials) return <ErrorAlert testId="platform-credentials-load-error">{t('platformCredentials.loadFailed')}</ErrorAlert>;
  return <PlatformCredentialsSetting views={credentials} replace={replacePlatformCredential} test={testPlatformCredential} create={createPlatformCredential} />;
}
