import { hiddenGuidelinesSections, type CommunityGuidelinesSection } from '@al-ummah/shared-types';
import { perTenant } from '@al-ummah/shared-types/per-tenant';
import { logger } from '@/lib/logger';

/** How long a change may take to reach visitors. */
const TTL_MS = 30_000;
/** Enough for a cold admin-api: a shorter wait would bring a hidden section back on a quiet site. */
const TIMEOUT_MS = 3000;
/** After a failed read, pages use what is known for this long before one asks again: an outage must not slow every visit. */
const RETRY_MS = 5000;

const recent = perTenant<{ hidden: CommunityGuidelinesSection[]; until: number } | null>(() => null);

/**
 * The guidelines sections an admin hid (admin-api GET /public/community-guidelines), read on the server
 * so the first HTML is already without them. A failed read keeps the last answer, however old; every section
 * shows only when there has never been one.
 */
export async function getHiddenGuidelinesSections(): Promise<CommunityGuidelinesSection[]> {
  const adminApi = process.env.ADMIN_API_URL;
  if (!adminApi) return [];
  const last = recent.value;
  if (last && Date.now() < last.until) return last.hidden;
  // One page asks again; the others use the last answer meanwhile
  if (last) recent.value = { hidden: last.hidden, until: Date.now() + TIMEOUT_MS };
  try {
    const response = await fetch(`${adminApi}/public/community-guidelines`, { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const hidden = hiddenGuidelinesSections(((await response.json()) as { hidden?: unknown } | null)?.hidden);
    recent.value = { hidden, until: Date.now() + TTL_MS };
    return hidden;
  } catch (error) {
    logger.warn('[community-guidelines] Hidden sections unavailable; using the last answer', { error: error instanceof Error ? error.message : String(error) });
    // Not `last`: another page may have had an answer meanwhile
    const hidden = recent.value?.hidden ?? [];
    recent.value = { hidden, until: Date.now() + RETRY_MS };
    return hidden;
  }
}
