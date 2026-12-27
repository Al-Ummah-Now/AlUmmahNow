import { getLongVideos, getMediaProviders, getOriginalsRetention, getTranscodeLimit } from '@/lib/api/admin';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { SettingsPage } from '@/components/settings';
import { ErrorAlert } from '@/components/ui';
import { logger } from '@/lib/logger';
import { ProviderSettings } from './ProviderSettings';
import { R2Settings } from './R2Settings';

export const dynamic = 'force-dynamic';

const TITLE_ID = 'media-providers-title';

/**
 * Media pipeline › Providers (docs/media-delivery/PROVIDERS.md): which providers take uploads (with per-channel
 * overrides) and serve playback, health thresholds and thumbnails. The measurements are the Delivery tab beside it.
 * Media:manage only. Cloudflare R2's settings (max concurrent transcodes, long videos on several machines and how long upload originals are kept, R2Settings.tsx) sit under the provider
 * settings. One Save for all of them, last.
 */
export default async function MediaProvidersPage() {
  if (!(await requireTab('/media', 'providers'))) return null;
  const { t } = await getI18n();

  const [providers, limit, retention, longVideos] = await Promise.all([
    getMediaProviders().catch((error: unknown) => {
      logger.error('[media] Failed to load provider settings', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }),
    getTranscodeLimit(),
    getOriginalsRetention(),
    getLongVideos(),
  ]);
  if (!limit.ok) logger.warn('[media] Transcode limit unavailable', { status: limit.status });
  if (!longVideos.ok) logger.warn('[media] Long videos setting unavailable', { status: longVideos.status });
  if (!retention.ok) logger.warn('[media] Originals retention unavailable', { status: retention.status });

  return (
    <div>
      <div className="mb-6 max-w-3xl">
        <h2 id={TITLE_ID} className="text-xl font-semibold text-fg">{t('mediaProviders.title')}</h2>
        <p className="text-fg-muted text-sm mt-1">{t('mediaProviders.intro')}</p>
      </div>

      <SettingsPage tab="providers" canSave={!!providers || limit.ok || retention.ok || longVideos.ok} className="">
      {providers ? (
        <ProviderSettings view={providers} labelledBy={TITLE_ID} />
      ) : (
        <ErrorAlert testId="providers-load-error">{t('mediaProviders.loadFailed')}</ErrorAlert>
      )}

      {/* Cloudflare R2's own settings (max concurrent transcodes); the Overview's live figure links here */}
      <R2Settings initial={limit.ok ? limit.data : null} longVideos={longVideos.ok ? longVideos.data : null} retention={retention.ok ? retention.data : null} />
      </SettingsPage>
    </div>
  );
}
