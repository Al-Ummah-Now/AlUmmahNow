import { getAiConfig, getAiFeedback } from '@/lib/api/admin';
import type { AiConfigView } from '@/lib/api/types';
import type { AiFeedbackView } from '@al-ummah/shared-types';
import { getI18n } from '@/i18n/server';
import { ErrorAlert, linkClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { SettingsForm } from './SettingsForm';

import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { ReturnLink } from '@/components/ReturnLink';
export const dynamic = 'force-dynamic';

export default async function AiSettingsPage() {
  const { t } = await getI18n();
  let config: AiConfigView | null = null;
  const failed = (what: string) => (e: unknown) => {
    logger.error('[ai-moderation] Failed to load', { what, error: e instanceof Error ? e.message : String(e) });
    return null;
  };
  let feedback: AiFeedbackView | null = null;
  [config, feedback] = await Promise.all([getAiConfig().catch(failed('config')), getAiFeedback().catch(failed('feedback'))]);

  return (
    <div>
      <div className="mb-6">
        <ReturnLink list="/moderation/ai" className={linkClass}>
          <span aria-hidden="true" className="inline-block rtl:rotate-180">&larr;</span> {t('ai.backToSignals')}
        </ReturnLink>
      </div>
      <h1 className="text-3xl font-bold text-fg mb-2">{t('ai.settingsTitle')}</h1>
      {config?.updatedAt && <p className="text-fg-muted mb-6">{fillNodes(t('ai.lastChanged'), { date: <LocalTime value={config.updatedAt} withTime /> })}</p>}
      {!config && <ErrorAlert testId="ai-config-error">{t('common.unknownError')}</ErrorAlert>}
      {config && <SettingsForm initial={config} feedback={feedback} />}
    </div>
  );
}
