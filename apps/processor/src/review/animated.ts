/**
 * Pictures that move (docs/specs/VIDEO-REVIEW.md §8). The models are shown a single picture, so a person looks at each
 * new one. The same file, byte for byte, is not asked about again once a person approved a review it was in.
 */
import { ANIMATED_PICTURE, noCaseAboutReviewSql, type D1Database } from '@al-ummah/shared-types';

export const ANIMATED = ANIMATED_PICTURE;

const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));

/** A GIF, a WebP with the animation bit, or a PNG with an animation chunk before its picture. */
export function isAnimated(data: ArrayBuffer | Uint8Array): boolean {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (ascii(bytes, 0, 4) === 'GIF8') return true;
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 8) === 'WEBPVP8X') return ((bytes[20] ?? 0) & 0x02) !== 0;
  if (ascii(bytes, 1, 3) !== 'PNG') return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 8; at + 8 <= bytes.length; at += 12 + view.getUint32(at)) {
    const type = ascii(bytes, at + 4, 4);
    if (type === 'acTL') return true;
    if (type === 'IDAT') return false;
  }
  return false;
}

/** A person approved a review this very file was in; one about an item under a child safety case does not count. */
export async function personApproved(db: D1Database, contentHash: string): Promise<boolean> {
  return !!(await db
    .prepare(
      `SELECT 1 AS approved FROM content_review_findings f JOIN content_reviews r ON r.id = f.review_id
       WHERE f.content_hash = ? AND f.category = '${ANIMATED_PICTURE}' AND r.decision = 'approve' AND r.decided_at IS NOT NULL AND ${noCaseAboutReviewSql('r')} LIMIT 1`,
    )
    .bind(contentHash)
    .first());
}
