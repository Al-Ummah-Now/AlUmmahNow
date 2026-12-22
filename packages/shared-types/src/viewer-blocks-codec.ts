/**
 * Viewer blocks as one short string (wiki AUN-VIEWER-BLOCKS): a signed-out device's list, kept by the web in
 * the `aun_vb` cookie and sent by its server to api-videos as `X-Viewer-Blocks`, so pages render without what
 * the viewer blocked. Ids only: `c<id>` / `u<id>` per entry (`C` / `U` when the id is a UUID packed to 22
 * characters), joined with `.` (never in an id). At most MAX_GUEST_VIEWER_BLOCKS, which keeps it near a
 * kilobyte; signed in, the account keeps more.
 */
import { UUID, packUuid, unpackUuid } from './uuid-pack';

export type ViewerBlockKindCode = 'channel' | 'user';

/** Most blocks a device keeps signed out: what fits a cookie. */
export const MAX_GUEST_VIEWER_BLOCKS = 50;

/** The header the web's server sends api-videos with a signed-out viewer's list. */
export const VIEWER_BLOCKS_HEADER = 'X-Viewer-Blocks';

const TARGET_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * `c<id>` / `u<id>` per entry (`C` / `U` when the id is a packed UUID), joined with `.` (never in an id).
 * Only the newest MAX_GUEST_VIEWER_BLOCKS.
 */
export function encodeViewerBlocks(entries: { kind: ViewerBlockKindCode; id: string }[]): string {
  return entries
    .filter((e) => TARGET_ID.test(e.id))
    .slice(0, MAX_GUEST_VIEWER_BLOCKS)
    .map((e) => {
      const tag = e.kind === 'channel' ? 'c' : 'u';
      return UUID.test(e.id) ? `${tag.toUpperCase()}${packUuid(e.id)}` : `${tag}${e.id}`;
    })
    .join('.');
}

export function decodeViewerBlocks(value: string | null | undefined): { kind: ViewerBlockKindCode; id: string }[] {
  if (!value) return [];
  const out: { kind: ViewerBlockKindCode; id: string }[] = [];
  const seen = new Set<string>();
  for (const part of value.split('.').slice(0, MAX_GUEST_VIEWER_BLOCKS)) {
    const tag = part[0];
    const rest = part.slice(1);
    const kind: ViewerBlockKindCode | null = tag === 'c' || tag === 'C' ? 'channel' : tag === 'u' || tag === 'U' ? 'user' : null;
    if (!kind) continue;
    const id = tag === 'C' || tag === 'U' ? unpackUuid(rest) : rest;
    if (!id || !TARGET_ID.test(id) || seen.has(`${kind}:${id}`)) continue;
    seen.add(`${kind}:${id}`);
    out.push({ kind, id });
  }
  return out;
}

