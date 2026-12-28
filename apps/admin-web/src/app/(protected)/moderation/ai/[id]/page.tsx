import { notFound } from 'next/navigation';
import { getAiSignal } from '@/lib/api/admin';
import { AdminApiError } from '@/lib/api/errors';
import type { AiSignalDetail } from '@/lib/api/types';
import { getI18n } from '@/i18n/server';
import { ErrorAlert, linkClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { getAdminSession } from '@/lib/auth';
import { answerOf, answersChange } from '@/lib/moderation/evidence';
import { SignalActions } from './actions';
import { SignalView } from './SignalView';
import { ReturnLink } from '@/components/ReturnLink';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function AiSignalPage({ params }: PageProps) {
  const { id } = await params;
  const { t, locale } = await getI18n();

  const viewerId = (await getAdminSession().catch(() => null))?.user.id ?? null;
  let detail: AiSignalDetail | null = null;
  try {
    detail = await getAiSignal(id);
  } catch (e) {
    if (e instanceof AdminApiError && e.status === 404) notFound();
    logger.error('[ai-moderation] Failed to load signal', { id, error: e instanceof Error ? e.message : String(e) });
  }

  return (
    <div>
      <div className="mb-6">
        <ReturnLink list="/moderation/ai" className={linkClass}>
          <span aria-hidden="true" className="inline-block rtl:rotate-180">&larr;</span> {t('ai.backToSignals')}
        </ReturnLink>
      </div>
      {!detail && <ErrorAlert testId="ai-signal-error">{t('errors.loadReport')}</ErrorAlert>}
      {detail && (
        <SignalView detail={detail} t={t} locale={locale}>
          <SignalActions
            signalId={detail.signal.id}
            verdict={detail.signal.decision === 'none' ? 'none' : detail.signal.decision === 'skipped' ? 'seen' : 'agree'}
            waits={detail.signal.review_status === 'pending' && !detail.signal.handled_action}
            canHide={!!detail.content?.canHide && !!detail.content.available}
            cannotHideType={!!detail.content && !detail.content.canHide}
            hidden={!!detail.content?.hiddenByModeration}
            hiddenByAi={detail.item?.hiddenBy === 'ai'}
            passed={detail.signal.decision === 'none'}
            missedCategory={detail.signal.missed_category ?? null}
            category={detail.signal.top_category}
            answer={detail.item ? answerOf(detail.item, viewerId) : null}
            changes={answersChange(detail.item)}
          />
        </SignalView>
      )}
    </div>
  );
}
