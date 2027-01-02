/**
 * The review queue's rules for the pictures and videos of /api/blur-corrections (docs/features/blur-women.md): what only a
 * senior reviewer may open there is closed here too, and where a minor is flagged the clear version asks for a fresh sign-in.
 * A file is known by what a review can be about: `video:<id>` (its covers too), or `<image_owners.kind>:<account or channel>`.
 * A review of a post, an avatar or a banner does not say which files those are, so it counts for all of that kind there.
 */
import type { D1Database } from '../types';
import { minorReviewSql, seniorOnlySql } from './queue';

const ABOUT = `CASE r.subject_type
  WHEN 'video' THEN 'video:' || r.subject_id WHEN 'livestream' THEN 'video:' || r.subject_id
  WHEN 'audio_track' THEN 'video:' || substr(r.subject_id, 1, instr(r.subject_id, ':') - 1)
  WHEN 'post' THEN 'post_image:' || substr(r.subject_id, 1, instr(r.subject_id, '/') - 1)
  WHEN 'avatar' THEN 'channel_avatar:' || r.subject_id
  WHEN 'banner' THEN 'channel_cover:' || r.subject_id WHEN 'channel_design' THEN 'channel_cover:' || r.subject_id
  WHEN 'profile_picture' THEN 'profile_avatar:' || r.subject_id WHEN 'profile_banner' THEN 'profile_cover:' || r.subject_id END`;

/** Everything that is closed to these roles, whatever became of the review. */
export async function closedFiles(db: D1Database, roles: readonly string[]): Promise<string[]> {
  const closed = seniorOnlySql(roles);
  if (!closed) return [];
  const { results } = await db.prepare(`SELECT DISTINCT ${ABOUT} AS about FROM content_reviews r WHERE ${closed}`).all<{ about: string | null }>();
  return (results ?? []).flatMap(({ about }) => about ?? []);
}

/** closed: a review of this file is for senior reviewers only, and these roles are not. minor: one is flagged in a review of it. */
export async function fileRisk(db: D1Database, roles: readonly string[], about: readonly string[]): Promise<{ closed: boolean; minor: boolean }> {
  const row = await db
    .prepare(`SELECT MAX(${seniorOnlySql(roles) ?? '0'}) AS closed, MAX(${minorReviewSql('r')}) AS minor FROM content_reviews r WHERE ${ABOUT} IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(about))
    .first<{ closed: number | null; minor: number | null }>();
  return { closed: !!row?.closed, minor: !!row?.minor };
}
