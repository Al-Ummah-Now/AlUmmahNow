/**
 * Viewer blocks the server can read (wiki AUN-VIEWER-BLOCKS), so a page is rendered without what the viewer
 * blocked and nothing blocked ever paints, not even before hydration.
 *
 * `aun_vb` (signed out): this device's list, ids only (the codec is shared with api-videos:
 * @al-ummah/shared-types viewer-blocks-codec). The list itself, with names, stays in localStorage; the cookie
 * mirrors it, the server renders from it and sends it to api-videos with its list reads. Signed in, the server
 * reads the account's list (lib/viewer-blocks/server.ts).
 */
import { MAX_GUEST_VIEWER_BLOCKS, decodeViewerBlocks, encodeViewerBlocks } from '@al-ummah/shared-types';

export const GUEST_BLOCKS_COOKIE = 'aun_vb';
/** Most blocks a device keeps signed out: what fits the cookie. Signed in, the account keeps 500. */
export const MAX_GUEST_BLOCKS = MAX_GUEST_VIEWER_BLOCKS;
/** A year: the list is the viewer's own choice, not a session */
export const BLOCKS_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * localStorage copy of the last `aun_vb` value this site wrote. The head script (guest-sync-script.ts) compares
 * it with the cookie: a cookie that differs (missing, expired, cleared or changed outside the site) is stale.
 */
export const GUEST_COOKIE_MIRROR_KEY = 'aun:viewer-blocks:cookie';

export const encodeGuestBlocks = encodeViewerBlocks;
export const decodeGuestBlocks = decodeViewerBlocks;

/** document.cookie for one of these, for a year, the whole site, never sent to other sites. */
export function blocksCookie(name: string, value: string): string {
  const secure = typeof location !== 'undefined' && location.protocol === 'https:' ? '; Secure' : '';
  return value
    ? `${name}=${value}; Path=/; Max-Age=${BLOCKS_COOKIE_MAX_AGE}; SameSite=Lax${secure}`
    : `${name}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
}
