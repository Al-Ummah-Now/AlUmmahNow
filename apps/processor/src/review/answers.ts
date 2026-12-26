/**
 * What the check learns from people's answers (docs/specs/VIDEO-REVIEW.md §12, admin-api migration 0076).
 *
 * - The same words or picture of the same item that a person called wrong are not raised again for that category.
 * - The second look at a text is shown a few answered findings, right and wrong.
 *
 * Nothing about a child is ever left out. What else must not get through (shared-types REVIEW_SEVERE_CATEGORIES) is left
 * out only when it was answered by itself, not with several others, and under the rules in force; as an example only
 * "right" is shown for it. Answers about an item under a case
 * are marked unusable by the database, so nothing about a case is read here.
 */
import { isSevereReviewCategory, REVIEW_CHILD_CATEGORIES, REVIEW_SEVERE_CATEGORIES, reviewSubjectId, type D1Database, type VideoReviewScanPayload } from '@al-ummah/shared-types';
import { silenceKey, type Silenced } from './looks';
import type { TextExample } from './provider';
import { REVIEW_PROMPT_VERSION } from './store';

type Subject = Pick<VideoReviewScanPayload, 'videoId' | 'subject' | 'trackId'>;
const typeOf = (p: Subject, subjectType?: string) => subjectType ?? p.subject ?? 'video';

const sqlList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');
const NEVER = sqlList(REVIEW_CHILD_CATEGORIES);
const SEVERE = sqlList(REVIEW_SEVERE_CATEGORIES);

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
         AND category NOT IN (${NEVER}) AND (category NOT IN (${SEVERE}) OR (bulk = 0 AND prompt_version = ?))
         AND COALESCE((SELECT c.status FROM content_reviews c WHERE c.subject_type = ? AND c.subject_id = ? AND c.decided_at IS NOT NULL ORDER BY c.decided_at DESC LIMIT 1), '') <> 'rejected'
         AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.entity_id IN (?, ?) AND (r.status <> 'dismissed' OR r.reason = 'child_safety'))
       LIMIT 1000`,
    )
    // A review names a post as <channel>/<post>, a report by its own id
    .bind(type, id, REVIEW_PROMPT_VERSION, type, id, p.videoId, id.slice(id.indexOf('/') + 1))
    .all<{ category: string; flag_key: string }>();
  return new Set((results ?? []).map((r) => silenceKey(r.category, r.flag_key)));
}

/** Examples of one kind for one category, and in one look: what they cost is known (about 450 tokens at most) */
const EACH = 2;
const IN_ALL = 8;
const EXAMPLE_CHARS = 160;

/** The latest answers whose words are still kept, by category; those given one by one before those given for several at once. */
export async function answeredExamples(db: D1Database, p: Subject, subjectType?: string): Promise<(categories: string[]) => TextExample[]> {
  const { results } = await db
    .prepare(
      `SELECT category, answer, quote FROM (SELECT * FROM content_review_answers ORDER BY updated_at DESC LIMIT 400)
       WHERE usable = 1 AND answer IN ('right', 'wrong') AND quote IS NOT NULL AND category NOT IN (${NEVER}) AND NOT (subject_type = ? AND subject_id = ?)
       ORDER BY bulk, updated_at DESC LIMIT 200`,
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

/** A post is gone for good (a review names it <channel>/<post>). */
export async function forgetPostAnswers(db: D1Database, channelId: string, postId: string): Promise<void> {
  await db.prepare("UPDATE content_review_answers SET usable = 0, reason = NULL, quote = NULL WHERE subject_type = 'post' AND subject_id = ?").bind(`${channelId}/${postId}`).run();
}

/** The video is gone for good: its answers teach nothing any more. */
export async function forgetReviewAnswers(db: D1Database, videoId: string): Promise<void> {
  await db
    .prepare("UPDATE content_review_answers SET usable = 0, reason = NULL, quote = NULL WHERE usable = 1 AND ((subject_type IN ('video', 'livestream') AND subject_id = ?) OR (subject_type = 'audio_track' AND subject_id >= ? AND subject_id < ?))")
    .bind(videoId, `${videoId}:`, `${videoId};`)
    .run();
}
