import { getSocialAdmin, getSocialHistory } from '@/lib/api/admin';
import { getAdminSession } from '@/lib/auth';
import { canManagePlatformSettings } from '@/lib/roles';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { ErrorAlert } from '@/components/ui';
import { logger } from '@/lib/logger';
import { SocialPostingView, type SocialTab } from './SocialPostingView';
import { featureStates } from '@/lib/features/states';

/** One tab of Social posting. */
export async function SocialTabPage({ tab }: { tab: SocialTab }) {
  if (!(await requireTab('/social', tab))) return null;
  const { t } = await getI18n();
  const session = await getAdminSession();
  const [viewResult, historyResult, features] = await Promise.all([
    getSocialAdmin().catch((error: unknown) => {
      logger.error('[social] Could not load the social posting settings', { error: String(error) });
      return null;
    }),
    tab === 'history'
      ? getSocialHistory().catch((error: unknown) => {
          logger.error('[social] Could not load the change history', { error: String(error) });
          return null;
        })
      : { entries: [] },
    tab === 'settings' ? featureStates() : {},
  ]);
  if (!viewResult || !historyResult) return <ErrorAlert testId="social-posting-error">{t('socialPosting.loadFailed')}</ErrorAlert>;
  return <SocialPostingView tab={tab} view={viewResult} history={historyResult.entries} canEdit={canManagePlatformSettings(session?.user.role)} features={features} />;
}
