/**
 * An uploaded picture that is no longer at its address: the check for women ended first and its clear file is private
 * (docs/features/blur-women.md §Uploaded pictures). The review looks at the clear one.
 */
import { clearPictureKey, PICTURE_BLUR_TABLE, pictureKey, type D1Database, type PictureBlur } from '@al-ummah/shared-types';
import { pictureOf, type Picture } from './pipeline';

interface Env {
  SEARCH_DB?: unknown;
  REVIEW_MEDIA?: { get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> };
}

const TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };

export async function privatePicture(env: Env, url: string): Promise<Picture | null> {
  const db = env.SEARCH_DB as D1Database | undefined;
  if (!db || !env.REVIEW_MEDIA || !URL.canParse(url)) return null;
  let path = new URL(url).pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Older imports keep the title as it is, a lone % too
  }
  const key = pictureKey(path);
  if (!key) return null;
  const row = await db
    .prepare(`SELECT clear_rev AS clearRev, ext FROM ${PICTURE_BLUR_TABLE} WHERE path = ? AND clear = 'private'`)
    .bind(key)
    .first<Pick<PictureBlur, 'clearRev' | 'ext'>>();
  const file = row && (await env.REVIEW_MEDIA.get(clearPictureKey(row)));
  return file ? pictureOf(TYPES[row.ext] ?? 'image/jpeg', await file.arrayBuffer()) : null;
}
