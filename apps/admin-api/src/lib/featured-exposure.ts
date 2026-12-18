import type { FeaturedSurface, SearchDb, SearchStatement } from '@al-ummah/shared-types';

// For a particular language and sign-in state, winning a pin means matching its
// audience AND missing every earlier audience. Each subscription predicate fixes
// one channel to true or false. Contradictory requirements give an empty audience.
const winningAudiences = `
  WITH languages(language) AS (VALUES ('en'), ('ar')),
  viewers(signed_in) AS (VALUES (0), (1)),
  rules AS (
    SELECT p.id, languages.language, signed_in,
      ROW_NUMBER() OVER (PARTITION BY languages.language, signed_in
        ORDER BY priority DESC, created_at DESC, p.id) AS rank,
      CASE WHEN signed_in AND audience IN ('subscribers', 'not_subscribed') THEN video.value ELSE '' END AS channel,
      CASE WHEN signed_in AND video.value <> '' AND audience = 'not_subscribed' THEN 0 ELSE 1 END AS required
    FROM featured_pins p JOIN json_each(?) video ON video.key = p.video_id
    CROSS JOIN languages CROSS JOIN viewers
    WHERE p.surface = ? AND deleted_at IS NULL AND video.value IS NOT NULL
      AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at > ?)
      AND p.language IN ('any', languages.language)
      AND (audience <> 'guests' OR NOT signed_in)
      AND (audience <> 'signed_in' OR signed_in)
      AND (audience <> 'subscribers' OR (signed_in AND video.value <> ''))
  ),
  requirements AS (
    SELECT candidate.id, candidate.language, candidate.signed_in, rule.channel,
      CASE WHEN rule.rank = candidate.rank THEN rule.required ELSE 1 - rule.required END AS required
    FROM rules candidate JOIN rules rule USING (language, signed_in)
    WHERE rule.rank <= candidate.rank
  ),
  bounds AS (
    SELECT id, language, signed_in, channel, MIN(required) AS lo, MAX(required) AS hi
    FROM requirements GROUP BY id, language, signed_in, channel
  ),
  winners AS (
    SELECT id, language, signed_in, json_group_object(channel, lo) FILTER (WHERE channel <> '') AS subscriptions
    FROM bounds GROUP BY id, language, signed_in
    HAVING MIN(lo = hi AND (channel <> '' OR lo = 1)) = 1
  )
`;

const snapshotKey = 'featured:before-mutation';
const activeVideoIds = `SELECT DISTINCT video_id FROM featured_pins WHERE surface = ? AND deleted_at IS NULL
  AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at > ?)`;

/** Capture both winner sets and record audience gains in the pin write's D1 transaction. */
export async function mutateFeaturedWithExposure(
  db: SearchDb,
  surface: FeaturedSurface,
  now: number,
  editedVideo: string,
  readChannel: (videoId: string) => Promise<string | null>,
  writes: SearchStatement[],
) {
  // Null marks an unavailable video. An empty string is a public video without a channel.
  const videos = new Map<string, string | null>();
  for (let attempt = 1; ; attempt++) {
    const { results = [] } = await db.prepare(activeVideoIds).bind(surface, now, now).all<{ video_id: string }>();
    const ids = new Set([editedVideo, ...results.map(row => row.video_id)]);
    await Promise.all([...ids].filter(id => !videos.has(id)).map(async id => videos.set(id, await readChannel(id))));
    const channels = JSON.stringify(Object.fromEntries(videos));
    const args = [channels, surface, now, now];
    try {
      return await db.batch([
        // A concurrent creation, restoration or reschedule can introduce a new video
        // during the R2 reads. Reject that snapshot atomically and load the missing video.
        db.prepare(`${winningAudiences}
          INSERT INTO search_meta (key, value, updated_at)
          SELECT ?, CASE WHEN EXISTS (
            SELECT video_id FROM (${activeVideoIds}) EXCEPT SELECT key FROM json_each(?)
          ) THEN NULL ELSE json_group_array(json_object('id', id, 'language', language, 'signed', signed_in, 'subs', json(subscriptions))) END, ?
          FROM winners`).bind(...args, snapshotKey, surface, now, now, channels, now),
        ...writes,
        // The new audience gained viewers iff the old one was empty or a constraint
        // of the old audience is no longer guaranteed by the new one.
        db.prepare(`${winningAudiences},
          previous AS (
            SELECT json_extract(j.value, '$.id') AS id, json_extract(j.value, '$.language') AS language,
              json_extract(j.value, '$.signed') AS signed_in, json_extract(j.value, '$.subs') AS subscriptions
            FROM search_meta m, json_each(m.value) j WHERE m.key = ?
          )
          INSERT INTO search_meta (key, value, updated_at)
          SELECT DISTINCT 'featured:exposed:' || w.id, w.id, ? FROM winners w
          LEFT JOIN previous p USING (id, language, signed_in)
          WHERE p.id IS NULL OR EXISTS (
            SELECT 1 FROM json_each(p.subscriptions) old
            WHERE NOT EXISTS (SELECT 1 FROM json_each(w.subscriptions) new WHERE new.key = old.key AND new.value = old.value)
          )
          ON CONFLICT(key) DO UPDATE SET updated_at = MAX(search_meta.updated_at, excluded.updated_at)
        `).bind(...args, snapshotKey, now),
        db.prepare('DELETE FROM search_meta WHERE key = ?').bind(snapshotKey),
      ]);
    } catch (error) {
      if (attempt >= 3 || !String(error).includes('NOT NULL constraint failed: search_meta.value')) throw error;
    }
  }
}
