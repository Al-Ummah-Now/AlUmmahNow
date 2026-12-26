/** An older version, in which AI moderation and the video review each check a title on their own. */
import type { AiRunner } from '../src/review/provider';
import { database, pictures, reviewTitle, scan, speech, type Database, type Item, type Outcome } from './common';

export { database, pictures, speech };
export const comment = (db: Database, ai: AiRunner, item: Item) => scan(db, ai, item, 'video_comment');

export async function title(db: Database, ai: AiRunner, item: Item): Promise<Outcome> {
  const moderation = await scan(db, ai, item, 'video_metadata');
  const review = await reviewTitle(ai, item);
  const failed = moderation.failed ?? review.failed;
  return { flagged: moderation.flagged || review.flagged, categories: [...new Set([...moderation.categories, ...review.categories])], parts: { moderation: moderation.categories, review: review.categories }, ...(failed ? { failed } : {}) };
}
