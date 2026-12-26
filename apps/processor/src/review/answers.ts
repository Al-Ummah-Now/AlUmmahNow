/**
 * What the check learns from people's answers (docs/specs/VIDEO-REVIEW.md §12, admin-api migration 0076).
 *
 * - The same words or picture of the same item that a person called wrong are not raised again for that category.
 * - The second look at a text is shown a few answered findings, right and wrong.
 *
 * Neither makes the check quieter about what must not get through (shared-types REVIEW_SEVERE_CATEGORIES): those are
 * raised again with the answer next to them, and only "right" is shown for them. Answers about an item under a case
 * are marked unusable by the database, so nothing about a case is read here.
 */
import { isSevereReviewCategory, reviewSubjectId, type D1Database, type VideoReviewScanPayload } from '@al-ummah/shared-types';
import { silenceKey, type Silenced } from './looks';
import type { TextExample } from './provider';

type Subject = Pick<VideoReviewScanPayload, 'videoId' | 'subject' | 'trackId'>;
const typeOf = (p: Subject, subjectType?: string) => subjectType ?? p.subject ?? 'video';

/**
 * Nothing is left out for an item a person rejected last, or that has a report which was not dismissed or is about
 * child safety.
 */
export async function silencedFindings(db: D1Database, p: Subject, subjectType?: string): Promise<Silenced> {
  const type = typeOf(p, subjectType);
  const id = reviewSubjectId(p);
  const { results } = await db
    .prepare(
      `SELECT category, flag_key FROM content_review_answers
       WHERE subject_type = ? AND subject_id = ? AND answer = 'wrong' AND usable = 1
         AND COALESCE((SELECT c.status FROM content_reviews c WHERE c.subject_type = ? AND c.subject_id = ? AND c.decided_at IS NOT NULL ORDER BY c.decided_at DESC LIMIT 1), '') <> 'rejected'
         AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.entity_id IN (?, ?) AND (r.status <> 'dismissed' OR r.reason = 'child_safety'))
       LIMIT 1000`,
    )
    // A review names a post as <channel>/<post>, a report by its own id
    .bind(type, id, type, id, p.videoId, id.slice(id.indexOf('/') + 1))
    .all<{ category: string; flag_key: string }>();
  return new Set((results ?? []).map((r) => silenceKey(r.category, r.flag_key)));
}

/** Examples of one kind for one category, and in one look: what they cost is known (about 450 tokens at most) */
const EACH = 2;
const IN_ALL = 8;
const EXAMPLE_CHARS = 160;
const NEVER = "'child_safety', 'minor_present', 'S3', 'S4'";

/** The latest answers whose words are still kept (they go with the review's media), by category. */
export async function answeredExamples(db: D1Database, p: Subject, subjectType?: string): Promise<(categories: string[]) => TextExample[]> {
  const { results } = await db
    .prepare(
      `SELECT a.category AS category, a.answer AS answer, f.quote AS quote
       FROM (SELECT * FROM content_review_answers ORDER BY updated_at DESC LIMIT 400) a
       JOIN content_review_findings f ON f.review_id = a.review_id AND (f.id = a.finding_id OR f.content_hash = a.flag_key) AND f.category = a.category
       WHERE a.usable = 1 AND a.answer IN ('right', 'wrong') AND a.source IN ('metadata', 'transcript') AND a.category NOT IN (${NEVER})
         AND f.quote IS NOT NULL AND NOT (a.subject_type = ? AND a.subject_id = ?)
       ORDER BY a.updated_at DESC LIMIT 200`,
    )
    // Its own answers would tell the check what to say
    .bind(typeOf(p, subjectType), reviewSubjectId(p))
    .all<TextExample>();
  const all = (results ?? []).filter((e) => e.answer === 'right' || !isSevereReviewCategory(e.category)).map((e) => ({ category: e.category, answer: e.answer, quote: e.quote.slice(0, EXAMPLE_CHARS) }));
  return (categories) =>
    categories
      .flatMap((category) => (['right', 'wrong'] as const).flatMap((answer) => all.filter((e) => e.category === category && e.answer === answer).slice(0, EACH)))
      .slice(0, IN_ALL);
}

/** The video is gone for good: its answers teach nothing any more. */
export async function forgetReviewAnswers(db: D1Database, videoId: string): Promise<void> {
  await db
    .prepare("UPDATE content_review_answers SET usable = 0 WHERE usable = 1 AND ((subject_type IN ('video', 'livestream') AND subject_id = ?) OR (subject_type = 'audio_track' AND subject_id >= ? AND subject_id < ?))")
    .bind(videoId, `${videoId}:`, `${videoId};`)
    .run();
}
