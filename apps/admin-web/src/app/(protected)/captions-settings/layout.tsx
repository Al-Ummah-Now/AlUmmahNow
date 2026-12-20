import { getCaptionSettings, type CaptionSettingsView as View } from '@/lib/api/captions';
import { getAdminSession } from '@/lib/auth';
import { canManageCreators, isSuperAdmin } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import { AreaLayout } from '@/components/AreaLayout';
import { ErrorAlert } from '@/components/ui';
import { CaptionSettingsProvider } from '@/components/captions/CaptionSettingsView';
import { logger } from '@/lib/logger';
import { featureStates, type FeatureStates } from '@/lib/features/states';
import { CAPTIONS_AREA } from './tabs';

export const dynamic = 'force-dynamic';

/**
 * Captions & translation (AUN-CAPTIONS §10), split into tabs (owner 2026-12-20: "why is this page not split into
 * tabs?"): Budget & usage, Transcription, Translation (models, languages, DeepL and its key), Titles & descriptions,
 * Quran editions and History, each its own route (nav-model SUB_PAGES). The settings are read once here and the
 * form's draft lives in CaptionSettingsProvider, which this layout keeps while the tabs change, so moving between
 * tabs keeps every edit; router.refresh() after a save reads them again. Every admin reads it; creators:manage
 * changes it (audited in admin-api); the DeepL API key is super admins only (DeeplKeyPanel). error.tsx keeps the
 * header and the tabs when a tab fails.
 */
export default async function CaptionSettingsLayout({ children }: { children: React.ReactNode }) {
  const { t } = await getI18n();
  const session = await getAdminSession();
  let view: View | null = null;
  let features: FeatureStates = {};
  try {
    [view, features] = await Promise.all([getCaptionSettings(), featureStates()]);
  } catch (e) {
    logger.error('[caption-settings] Could not load the settings', { error: e instanceof Error ? e.message : String(e) });
  }
  const frame = (content: React.ReactNode) => (
    <AreaLayout area={CAPTIONS_AREA} title="captionSettings.title" subtitle="captionSettings.subtitle" noAccess="captionSettings.noAccess" noAccessTestId="caption-settings-no-access" tabsLabel="subPages.captions.label" testId="captions-tabs" tabTestIdPrefix="captions-tab-">
      {content}
    </AreaLayout>
  );
  if (!view) return frame(<ErrorAlert testId="caption-settings-load-error">{t('captionSettings.loadFailed')}</ErrorAlert>);
  return (
    <CaptionSettingsProvider view={view} canManage={canManageCreators(session?.user.role)} features={features} canManageDeeplKey={isSuperAdmin(session?.user.role)}>
      {frame(children)}
    </CaptionSettingsProvider>
  );
}
