/**
 * Viewer blocks on the server (wiki AUN-VIEWER-BLOCKS): what the layout hands ViewerBlocksProvider, so pages
 * render without what the viewer blocked (server HTML and the first client render alike), and the headers
 * that let api-videos filter the lists the server reads (the token, or a guest's list as X-Viewer-Blocks).
 *
 * - Signed out: this device's list from the `aun_vb` cookie (lib/viewer-blocks/cookie.ts).
 * - Signed in: the account's list (GET /api/blocked-channels), read for every page: a block made on another
 *   device applies to the very next page here.
 */
import { cache } from 'react';
import { cookies } from 'next/headers';
import { buildApiUrl } from '@/lib/api/api-client';
import { getServerAuthContext } from '@/lib/api/server-auth';
import { logger } from '@/lib/logger-server';
import { NOT_INTERESTED_HEADER, VIEWER_BLOCKS_HEADER, decodeNotInterested, encodeNotInterested } from '@al-ummah/shared-types';
import { NOT_INTERESTED_COOKIE } from '@/lib/not-interested/device';
import { GUEST_BLOCKS_COOKIE, decodeGuestBlocks, encodeGuestBlocks } from './cookie';
import type { BlockEntry, BlockKind } from './store';

export interface InitialViewerBlocks {
  /** Whose list it is (null: this device's, signed out) */
  userId: string | null;
  /** The list; null when it could not be read (the provider then reads it in the browser) */
  entries: BlockEntry[] | null;
}

/** How long a page waits for the account's list before rendering without it */
const READ_TIMEOUT_MS = 2500;

async function readCookie(name: string): Promise<string | undefined> {
  try {
    return (await cookies()).get(name)?.value;
  } catch {
    return undefined;
  }
}

export const initialViewerBlocks = cache(async (userId: string | null): Promise<InitialViewerBlocks> => {
  if (!userId) {
    const entries = decodeGuestBlocks(await readCookie(GUEST_BLOCKS_COOKIE)).map((e) => ({ ...e, blockedAt: '' }));
    return { userId: null, entries };
  }
  try {
    const auth = await getServerAuthContext();
    if (!auth?.accessToken || auth.userId !== userId) return { userId, entries: null };
    const response = await fetch(buildApiUrl('/api/blocked-channels'), {
      headers: { Accept: 'application/json', Authorization: `Bearer ${auth.accessToken}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.warn('[ViewerBlocks] Could not read the account\'s list for the page', { status: response.status });
      return { userId, entries: null };
    }
    const body = (await response.json()) as { items?: { kind: BlockKind; id: string; blockedAt: string }[] };
    return { userId, entries: (body.items ?? []).map(({ kind, id, blockedAt }) => ({ kind, id, blockedAt })) };
  } catch (error) {
    logger.warn('[ViewerBlocks] Account list read failed', { error: error instanceof Error ? error.message : String(error) });
    return { userId, entries: null };
  }
});

/**
 * Headers for a public list read from the server, so api-videos leaves out what the viewer blocked before the
 * list reaches the page (server HTML and the data embedded in it alike): the token when signed in, this
 * device's list (the `aun_vb` cookie) as X-Viewer-Blocks when signed out. Empty when there is nothing to send.
 */
export async function viewerBlockHeaders(): Promise<Record<string, string>> {
  try {
    const auth = await getServerAuthContext();
    if (auth?.accessToken) return { Authorization: `Bearer ${auth.accessToken}` };
  } catch {
    // Read as a guest
  }
  return guestBlockHeaders();
}

/**
 * Signed out: this device's lists as X-Viewer-Blocks and X-Not-Interested (Epic 29.11), re-encoded so only
 * valid entries are sent.
 */
export async function guestBlockHeaders(): Promise<Record<string, string>> {
  const entries = decodeGuestBlocks(await readCookie(GUEST_BLOCKS_COOKIE));
  const notInterested = decodeNotInterested(await readCookie(NOT_INTERESTED_COOKIE));
  return {
    ...(entries.length ? { [VIEWER_BLOCKS_HEADER]: encodeGuestBlocks(entries) } : {}),
    ...(notInterested.length ? { [NOT_INTERESTED_HEADER]: encodeNotInterested(notInterested) } : {}),
  };
}
