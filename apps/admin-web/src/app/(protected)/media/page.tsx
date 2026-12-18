import Link from '@/components/AppLink';
import { getMediaLive, listProcessingVideos } from '@/lib/api/admin';
import type { ReconcilerStats } from '@/lib/api/types';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { cardClass, linkClass } from '@/components/ui';
import { SectionLoadError } from '@/components/SectionLoadError';
import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { logger } from '@/lib/logger';
import { LiveTranscodes } from './LiveTranscodes';
import { FILTER_LABEL, type ProcessingFilter } from './processing/labels';
import { R2_SETTINGS_ID } from './providers/limit-form';

import { HelpCard } from '@/components/help/HelpCard';
export const dynamic = 'force-dynamic';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What the background check flagged, each a link into Processing with that filter. */
const FLAGGED: { filter: ProcessingFilter; count: (r: ReconcilerStats) => number }[] = [
  { filter: 'failed', count: (r) => r.flagged.failed },
  { filter: 'stalled', count: (r) => r.flagged.stalled },
  { filter: 'needs_reupload', count: (r) => r.flagged.needsReupload },
];

/**
 * Media pipeline › Overview: the transcoder now (running against the concurrent-transcodes setting, the queue, the
 * oldest wait; moderators read it too) and, for admins who may open Processing, the background check's last run with
 * what it flagged. Its two reads are separate: one failing leaves the other in place.
 */
export default async function MediaOverviewPage() {
  const access = await requireTab('/media', 'overview');
  if (!access) return null;
  const { t } = await getI18n();
  const [liveResult, checkResult] = await Promise.allSettled([
    getMediaLive(),
    access.processing ? listProcessingVideos({ status: 'stuck', limit: 1 }) : Promise.resolve(null),
  ]);
  if (liveResult.status === 'rejected') logger.error('[media] Failed to load the live transcodes', { error: message(liveResult.reason) });
  if (checkResult.status === 'rejected') logger.error('[media] Failed to load the background check', { error: message(checkResult.reason) });
  const live = liveResult.status === 'fulfilled' && liveResult.value.ok ? liveResult.value.data : null;
  const check = checkResult.status === 'fulfilled' ? checkResult.value : undefined;
  const r = check?.reconciler ?? null;

  return (
    <div>
      {/* A moderator's only tab: say why there is nothing else */}
      {!access.media && <p className="street-plate mb-4 text-sm text-fg-muted" data-testid="media-read-only">{t('mediaDelivery.readOnlyNote')}</p>}
      {/* "N of <setting>"; the setting itself is on Providers → Cloudflare R2 settings */}
      <LiveTranscodes initial={live} settingsHref={access.media ? `/media/providers#${R2_SETTINGS_ID}` : undefined} />

      {access.processing && (
        <HelpCard help="media.background-check" className={`${cardClass} mt-6`} data-testid="media-attention" aria-labelledby="media-attention-title">
          <h2 id="media-attention-title" className="text-lg font-semibold text-fg mb-1">{t('processing.reconcilerTitle')}</h2>
          {check === undefined ? (
            <SectionLoadError testId="media-attention-error" message={t('processing.loadFailed')} retry={t('common.retry')} />
          ) : !r ? (
            <p className="text-fg-muted text-sm">{t('processing.reconcilerNever')}</p>
          ) : (
            <>
              <p className="text-fg-muted text-sm mb-3" data-last-run={r.lastRunAt}>
                {fillNodes(t('processing.reconcilerLast', { scanned: r.scanned, notReady: r.notReady, started: r.loopsStarted }), { date: <LocalTime value={r.lastRunAt} withTime /> })}
              </p>
              <h3 className="text-sm font-semibold text-fg mb-1">{t('mediaArea.attentionTitle')}</h3>
              {FLAGGED.every((f) => f.count(r) === 0) ? (
                <p className="text-fg-muted text-sm" data-testid="media-attention-none">{t('mediaArea.attentionNone')}</p>
              ) : (
                <>
                  <p className="text-fg-muted text-sm mb-2">{t('mediaArea.attentionBody')}</p>
                  <ul className="flex flex-wrap gap-x-6 gap-y-1">
                    {FLAGGED.filter((f) => f.count(r) > 0).map((f) => (
                      <li key={f.filter}>
                        <Link href={`/media/processing?${new URLSearchParams({ status: f.filter })}`} className={linkClass} data-testid={`media-attention-${f.filter}`}>
                          {t('mediaArea.attentionItem', { label: t(FILTER_LABEL[f.filter]), count: f.count(r) })}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
        </HelpCard>
      )}
    </div>
  );
}
