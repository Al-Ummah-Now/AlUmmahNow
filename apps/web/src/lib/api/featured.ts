'use server';

/**
 * The featured video at the top of Home and Explore (GET /api/discovery/featured, wiki
 * AUN-FEED-RANKING §3): an admin's pin for this viewer, else the automatic pick. Read as the viewer
 * (their session, when signed in), because pins can target guests, signed-in viewers or a channel's
 * subscribers, and a signed-in viewer skips what they already watched.
 */
import type { VideoObject } from '@/interfaces';
import { apiRequestServerResult, buildApiUrl } from './api-client';
import { getServerAuthContext } from './server-auth';
import { logger } from '@/lib/logger-server';

export type FeaturedSurface = 'home' | 'explore';

export interface FeaturedResult {
  /** The featured video; null when no public video qualifies (the page then shows no hero) */
  video: VideoObject | null;
  source: 'pin' | 'automatic' | 'newest';
}

/** The featured video for this viewer, or undefined when the API could not be read. */
export async function getFeatured(surface: FeaturedSurface, language: 'en' | 'ar'): Promise<FeaturedResult | undefined> {
  const safeSurface = surface === 'explore' ? 'explore' : 'home';
  const safeLanguage = language === 'ar' ? 'ar' : 'en';
  try {
    const result = await apiRequestServerResult<{ success: boolean; data: VideoObject | null; metadata?: { source?: FeaturedResult['source'] } }>(
      { method: 'GET', url: buildApiUrl(`/api/discovery/featured?surface=${safeSurface}&language=${safeLanguage}`), functionName: 'getFeatured' },
      async () => {
        const auth = await getServerAuthContext();
        if (!auth?.accessToken) return null;
        return { ...auth, channelId: auth.channelId === auth.userId ? undefined : auth.channelId };
      },
    );
    if (!result.data?.success) {
      if (result.status !== null) logger.warn('[getFeatured] API error', { status: result.status, surface: safeSurface });
      return undefined;
    }
    return { video: result.data.data ?? null, source: result.data.metadata?.source ?? 'automatic' };
  } catch (error) {
    logger.error('[getFeatured] Request failed', { error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}
