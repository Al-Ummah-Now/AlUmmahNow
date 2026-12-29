/**
 * Rows the specs write straight into the stack's databases, each with an id of the spec's own under
 * E2E_ENTITY_PREFIX. A spec deletes them in its afterAll, but Playwright skips that when it has to end a worker
 * whose page stopped answering: its rows stayed, and the job failed although the retry had passed. The
 * teardown removes them by that id. The product never writes such an id, so a row the product should
 * have erased is still found and reported.
 *
 * Children before their parents. test/e2e-seeded-rows.test.ts fails for a seeded table that is missing here.
 */
export const SEEDED_ROWS: readonly { database: string; table: string; column: string }[] = [
  { database: 'al-ummah-now-reports', table: 'content_review_answers', column: 'review_id' },
  { database: 'al-ummah-now-reports', table: 'content_review_findings', column: 'review_id' },
  { database: 'al-ummah-now-reports', table: 'content_reviews', column: 'id' },
  { database: 'al-ummah-now-reports', table: 'moderation_actions', column: 'signal_id' },
  { database: 'al-ummah-now-reports', table: 'moderation_signals', column: 'id' },
  { database: 'al-ummah-now-reports', table: 'contact_notes', column: 'message_id' },
  { database: 'al-ummah-now-reports', table: 'contact_messages', column: 'id' },
  { database: 'al-ummah-now-search', table: 'kids_checks', column: 'video_id' },
  { database: 'al-ummah-now-search', table: 'playback_failure_daily', column: 'video_id' },
  { database: 'al-ummah-now-search', table: 'caption_versions', column: 'video_id' },
  { database: 'al-ummah-now-search', table: 'caption_version_counters', column: 'video_id' },
  { database: 'al-ummah-now-search', table: 'caption_jobs', column: 'id' },
];

/** The statements that delete this run's seeded rows. `instr`, not LIKE: an underscore in the prefix is no wildcard. */
export function seededRowDeletes(prefix: string): { database: string; sql: string }[] {
  if (!/^[A-Za-z0-9_-]{8,}$/.test(prefix)) throw new Error('A run\'s entity prefix is needed: an empty one would delete every row');
  return SEEDED_ROWS.map(({ database, table, column }) => ({ database, sql: `DELETE FROM ${table} WHERE instr(${column}, '${prefix}') = 1` }));
}
