import { BackLink } from '@/components/content/parts';
import { ErrorAlert } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { getKidsCheckSettings } from '@/lib/api/kids-check';
import type { KidsCheckSettingsView } from '@/lib/api/kids-check-types';
import { logger } from '@/lib/logger';
import { KidsCheckSettingsForm } from './KidsCheckSettingsForm';

export const dynamic = 'force-dynamic';

/** Kids check settings: the check itself and its daily AI budget. Reviewers read them; admins change them (audited). */
export default async function KidsCheckSettingsPage() {
  const { t } = await getI18n();
  let view: KidsCheckSettingsView | null = null;
  try {
    view = await getKidsCheckSettings();
  } catch (e) {
    logger.error('[kids-check] Failed to load the settings', { error: e instanceof Error ? e.message : String(e) });
  }
  return (
    <div className="space-y-6">
      <BackLink href="/moderation/review/kids" label={t('kidsCheck.back')} />
      <h1 className="text-2xl font-bold text-fg">{t('kidsCheck.settings.title')}</h1>
      {view ? <KidsCheckSettingsForm initial={view} /> : <ErrorAlert testId="kids-settings-error">{t('kidsCheck.settings.loadError')}</ErrorAlert>}
    </div>
  );
}
