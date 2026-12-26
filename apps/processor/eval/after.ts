/** The version in this checkout: a title is checked once, and the video review takes that result over. */
import type { VideoReviewScanPayload } from '@al-ummah/shared-types';
import { askHere } from '../src/moderation/written';
import { writtenResult } from '../src/review/written';
import type { AiRunner } from '../src/review/provider';
import { confirmMarks } from '../src/text-check/judge';
import { plainText } from '../src/text-check/rules';
import { createLogger } from '@al-ummah/logger';
import { database, envOf, fieldsOf, held, pictures, scan, speech, writtenText, type Database, type Item, type Outcome } from './common';

export { database, pictures, speech };
export const comment = (db: Database, ai: AiRunner, item: Item) => scan(db, ai, item, 'video_comment');

export async function title(db: Database, ai: AiRunner, item: Item): Promise<Outcome> {
  const moderation = await scan(db, ai, item, 'video_metadata');
  if (moderation.failed) return moderation;
  const findings = await writtenResult(envOf(db, ai), { videoId: item.id, metadataText: writtenText(item), trigger: 'upload', queuedAt: new Date().toISOString() } as VideoReviewScanPayload, undefined);
  if (!Array.isArray(findings)) return { ...moderation, failed: 'no result to take over' };
  const review = held(findings);
  return { ...review, flagged: moderation.flagged || review.flagged, categories: [...new Set([...moderation.categories, ...review.categories])], parts: { moderation: moderation.categories, review: review.categories } };
}

/** What the second look says about marks the guard made and the first look did not. */
export async function hinted(db: Database, ai: AiRunner, item: Item, marks: string[]): Promise<Outcome> {
  const ask = askHere({ ai, db, logger: createLogger('eval', { logLevel: 'error' }), spent: 0 });
  const text = plainText(writtenText(item));
  const about = { kind: 'title, description and tags of a video', fields: fieldsOf(item).map((f) => ({ ...f, text: plainText(f.text) })) };
  const judged = await confirmMarks(ask, { text, about }, marks.map((category) => ({ category, score: 0.9 })));
  const standing = judged.found.filter((f) => f.confirmed || f.category === 'S4');
  return { flagged: standing.length > 0, categories: standing.map((f) => f.category) };
}
