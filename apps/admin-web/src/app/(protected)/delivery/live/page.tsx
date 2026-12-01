import { getMediaLive, getMediaQoeLive } from '@/lib/api/admin';
import { getAdminSession } from '@/lib/auth';
import { canManageMedia } from '@/lib/roles';
import { logger } from '@/lib/logger';
import { LiveTranscodes } from '../LiveTranscodes';
import { LiveQoe } from '../LiveQoe';
import { R2_SETTINGS_ID } from '../../media-providers/limit-form';

export const dynamic = 'force-dynamic';

/**
 * Delivery › Live: the transcodes running now against the max concurrent transcodes (the setting is on Video
 * providers, linked from it), and playback quality now. Moderators (media:read) see the transcodes, read only.
 */
export default async function DeliveryLivePage() {
  const session = await getAdminSession();
  const manage = canManageMedia(session?.user.role);
  const [liveResult, qoeResult] = await Promise.allSettled([getMediaLive(), manage ? getMediaQoeLive() : Promise.resolve(null)]);
  if (liveResult.status === 'rejected') logger.error('[delivery] Failed to load the live transcodes', { error: liveResult.reason instanceof Error ? liveResult.reason.message : String(liveResult.reason) });
  if (qoeResult.status === 'rejected') logger.error('[delivery] Failed to load playback now', { error: qoeResult.reason instanceof Error ? qoeResult.reason.message : String(qoeResult.reason) });
  const live = liveResult.status === 'fulfilled' && liveResult.value.ok ? liveResult.value.data : null;
  const qoe = qoeResult.status === 'fulfilled' && qoeResult.value?.ok ? qoeResult.value.data : null;
  return (
    <div>
      {/* "N of <setting>"; the setting itself is on Video providers → Cloudflare R2 settings */}
      <LiveTranscodes initial={live} settingsHref={manage ? `/media-providers#${R2_SETTINGS_ID}` : undefined} />
      {manage && <LiveQoe initial={qoe} />}
    </div>
  );
}
