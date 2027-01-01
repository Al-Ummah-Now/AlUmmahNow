import { hiddenGuidelinesSections, type CommunityGuidelinesSection } from '@al-ummah/shared-types';
import { perTenant } from '@al-ummah/shared-types/per-tenant';
import { logger } from '@/lib/logger';

/** How long a change may take to reach visitors. */
const TTL_MS = 30_000;
/** Enough for a cold admin-api: a shorter wait would bring a hidden section back on a quiet site. */
const TIMEOUT_MS = 3000;

const recent = perTenant<{ hidden: CommunityGuidelinesSection[]; until: number } | null>(() => null);

/**
 * The guidelines sections an admin hid (admin-api GET /public/community-guidelines), read on the server
 * so the first HTML is already without them. Every section shows when it cannot be read.
 */
export async function getHiddenGuidelinesSections(): Promise<CommunityGuidelinesSection[]> {
  const adminApi = process.env.ADMIN_API_URL;
  if (!adminApi) return [];
  if (recent.value && Date.now() < recent.value.until) return recent.value.hidden;
  try {
    const response = await fetch(`${adminApi}/public/community-guidelines`, { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const hidden = hiddenGuidelinesSections(((await response.json()) as { hidden?: unknown } | null)?.hidden);
    recent.value = { hidden, until: Date.now() + TTL_MS };
    return hidden;
  } catch (error) {
    logger.warn('[community-guidelines] Hidden sections unavailable; the page shows all', { error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}
