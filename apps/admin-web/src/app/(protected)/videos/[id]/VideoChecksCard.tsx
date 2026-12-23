import type { Locale } from '@/i18n/config';
import type { Translator } from '@/i18n/translate';
import { getVideoChecks } from '@/lib/api/review';
import { logger } from '@/lib/logger';
import { VideoChecksView } from './VideoChecksView';

/** "Moderation check" on a video's page: it loads by itself, so a failure never takes the page with it. */
export async function VideoChecksCard({ videoId, t, locale }: { videoId: string; t: Translator; locale: Locale }) {
  const checks = await getVideoChecks(videoId).catch((e: unknown) => {
    logger.warn('[videos] Moderation checks not loaded', { videoId, error: e instanceof Error ? e.message : String(e) });
    return null;
  });
  return <VideoChecksView checks={checks} t={t} locale={locale} />;
}
