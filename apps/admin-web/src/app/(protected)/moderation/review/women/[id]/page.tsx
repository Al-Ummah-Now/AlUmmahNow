import { notFound } from 'next/navigation';
import { BackLink, Notice } from '@/components/content/parts';
import { ErrorAlert } from '@/components/ui';
import { PageTexts } from '@/i18n/PageTexts';
import { getI18n } from '@/i18n/server';
import { getBlurCase, getBlurOverview } from '@/lib/api/blur-women';
import type { BlurCaseView } from '@/lib/api/blur-women-types';
import { AdminApiError } from '@/lib/api/errors';
import { requireTab } from '@/lib/area-access';
import { logger } from '@/lib/logger';
import { BlurCase } from './BlurCase';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ id: string }>;
}

/** One picture or video: what people say, what everybody sees, and what the team decides. The clear one is not in this page: it comes when somebody asks for it. */
export default async function BlurCasePage({ params }: PageProps) {
  if (!(await requireTab('/moderation/review', 'women'))) return null;
  const { id } = await params;
  const { t } = await getI18n();
  let detail: BlurCaseView | null = null;
  let on = true;
  let closed = false;
  try {
    on = (await getBlurOverview()) !== null;
    if (on) detail = await getBlurCase(id);
  } catch (e) {
    if (e instanceof AdminApiError && (e.status === 404 || e.status === 400)) notFound();
    closed = e instanceof AdminApiError && e.body?.reason === 'senior_only';
    if (!closed) logger.error('[blur-women] Failed to load the case', { id, error: e instanceof Error ? e.message : String(e) });
  }
  return (
    <div className="space-y-6">
      <BackLink href="/moderation/review/women" label={t('blurWomen.back')} testId="women-back" />
      {detail ? <PageTexts of="blurWomen"><BlurCase detail={detail} /></PageTexts> : on ? <ErrorAlert testId="women-error">{t(closed ? 'blurWomen.errors.senior_only' : 'blurWomen.loadError')}</ErrorAlert> : <Notice testId="women-off">{t('blurWomen.off')}</Notice>}
    </div>
  );
}
