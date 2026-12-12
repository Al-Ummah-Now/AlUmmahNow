import { isSocialNetwork, type SocialNetwork } from '@al-ummah/shared-types';
import { buildApiUrl } from '@/lib/api/api-client';
import { logger } from '@/lib/logger';

// The public endpoint permits five minutes of reuse. Keep settled names only.
let recent: { url: string; until: number; networks: SocialNetwork[] } | undefined;

/** The networks a creator can connect (api-videos GET /api/social/networks); none when it can't be read. */
export async function getHelpNetworks(): Promise<SocialNetwork[]> {
  try {
    const url = buildApiUrl('/api/social/networks');
    const now = Date.now();
    if (recent?.url === url && now < recent.until) return recent.networks;
    const res = await fetch(url, { cache: 'no-store', credentials: 'omit' });
    if (!res.ok) return [];
    const body = (await res.json()) as { networks?: unknown[] };
    if (!Array.isArray(body.networks)) return [];
    const networks = body.networks.filter(isSocialNetwork);
    if (res.headers.get('cache-control') === 'public, max-age=300') {
      const age = Number(res.headers.get('age') ?? 0);
      recent = { url, networks, until: now + (300 - Math.max(0, age)) * 1000 };
    }
    return networks;
  } catch (error) {
    logger.warn('[help] Social networks unavailable; Help names none', { error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}
