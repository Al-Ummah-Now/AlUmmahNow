import { isSocialNetwork, type SocialNetwork } from '@al-ummah/shared-types';
import { buildApiUrl } from '@/lib/api/api-client';
import { logger } from '@/lib/logger';
import { perTenant } from '@al-ummah/shared-types/per-tenant';

// The public endpoint permits five minutes of reuse. Keep settled names only.
const recent = perTenant<{ url: string; until: number; networks: SocialNetwork[] } | undefined>(() => undefined);

/** The networks a creator can connect (api-videos GET /api/social/networks); none when it can't be read. */
export async function getHelpNetworks(): Promise<SocialNetwork[]> {
  try {
    const url = buildApiUrl('/api/social/networks');
    const now = Date.now();
    if (recent.value?.url === url && now < recent.value.until) return recent.value.networks;
    const res = await fetch(url, { cache: 'no-store', credentials: 'omit' });
    if (!res.ok) return [];
    const body = (await res.json()) as { networks?: unknown[] };
    if (!Array.isArray(body.networks)) return [];
    const networks = body.networks.filter(isSocialNetwork);
    if (res.headers.get('cache-control') === 'public, max-age=300') {
      const age = Number(res.headers.get('age') ?? 0);
      recent.value = { url, networks, until: now + (300 - Math.max(0, age)) * 1000 };
    }
    return networks;
  } catch (error) {
    logger.warn('[help] Social networks unavailable; Help names none', { error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}
