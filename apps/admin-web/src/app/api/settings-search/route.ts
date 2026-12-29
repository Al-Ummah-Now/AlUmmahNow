/**
 * The settings the signed-in admin can search for and jump to (lib/settings-search): names, places and related words
 * in both languages, never a value. The search (⌘K) asks for it when it first opens.
 */
import { getAdminSession } from '@/lib/auth';
import { listCreatorTierDefinitions } from '@/lib/api/creators';
import { logger } from '@/lib/logger';
import { navAccessFor } from '@/lib/nav-access-for';
import { buildSettingsIndex, type IndexedTier } from '@/lib/settings-search/build';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const headers = { 'Cache-Control': 'private, no-store' };
  const session = await getAdminSession();
  if (!session) return Response.json({ success: false, error: 'Not authenticated' }, { status: 401, headers });
  const access = navAccessFor(session.user.role);
  let tiers: readonly IndexedTier[] = [];
  if (!access.reviewOnly) {
    try {
      tiers = await listCreatorTierDefinitions();
    } catch (error) {
      // The tiers' own names are missing from the results; every setting is still there
      logger.warn('[settings-search] Creator tiers could not be read', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return Response.json(buildSettingsIndex(access, tiers), { headers });
}
