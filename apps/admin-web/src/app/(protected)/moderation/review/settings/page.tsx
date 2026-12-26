import { getReviewAccuracy, getReviewSettings, type ReviewSettingsView } from '@/lib/api/review';
import { getI18n } from '@/i18n/server';
import { ErrorAlert, linkClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { getAdminSession } from '@/lib/auth';
import { canManageReviewSettings } from '@/lib/roles';
import { AdminApiError } from '@/lib/api/errors';
import type { ReviewAccuracyView } from '@al-ummah/shared-types';
import { ReviewAccuracy } from './ReviewAccuracy';
import { ReviewSettingsForm } from './ReviewSettingsForm';

import { HelpCard } from '@/components/help/HelpCard';
import { ReturnLink } from '@/components/ReturnLink';
export const dynamic = 'force-dynamic';

/**
 * Review settings (admins; every threshold editable, VR5; ETA VR6; budget VR14; retention VR12).
 * Moderators and reviewers (VR7) see them read-only: admin-api changes them for admins only.
 */
export default async function ReviewSettingsPage() {
  const { t } = await getI18n();
  const canEdit = canManageReviewSettings((await getAdminSession())?.user.role);
  const read = <T,>(what: string, value: Promise<T>): Promise<T | 'failed' | null> =>
    value.catch((e: unknown) => {
      logger.error('[review] Failed to load', { what, error: e instanceof Error ? e.message : String(e) });
      // An older admin-api does not have it: nothing is said then
      return e instanceof AdminApiError && e.status === 404 ? null : 'failed';
    });
  const [settings, accuracy] = await Promise.all([read<ReviewSettingsView>('settings', getReviewSettings()), canEdit ? read<ReviewAccuracyView>('accuracy', getReviewAccuracy()) : null]);
  const view = settings === 'failed' ? null : settings;
  return (
    <div className="space-y-6">
      <ReturnLink list="/moderation/review" className={linkClass}>
        <span aria-hidden="true" className="inline-block rtl:rotate-180">&larr;</span> {t('review.back')}
      </ReturnLink>
      <h1 className="text-2xl font-bold text-fg">{t('review.settings.title')}</h1>
      {!view && <ErrorAlert testId="review-settings-error">{t('review.settings.failed')}</ErrorAlert>}
      {view && !view.allowedHere && <HelpCard as="p" help="moderation.review-not-here" className="rounded border border-border bg-surface-2 p-3 text-fg" data-testid="review-not-here">{t('review.settings.notHere')}</HelpCard>}
      {view && !canEdit && <p className="text-fg-subtle" data-testid="review-settings-read-only">{t('review.settings.readOnly')}</p>}
      {accuracy === 'failed' && <ErrorAlert testId="review-accuracy-error">{t('review.accuracy.loadFailed')}</ErrorAlert>}
      {accuracy && accuracy !== 'failed' && <ReviewAccuracy view={accuracy} />}
      {view && <ReviewSettingsForm initial={view.settings} canEdit={canEdit} />}
    </div>
  );
}
