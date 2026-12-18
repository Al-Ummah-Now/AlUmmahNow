-- Release-notes indexing without the GitHub REST API (lib/release-notes-index.ts).
--   release_notes_jobs.retry_at         when the queue delivers a 'retrying' job again (a GitHub rate limit can ask
--                                       for up to an hour); null in every other state
--   release_notes_backfill.after_tag    the release the next page of older releases starts after, while page > 0
ALTER TABLE release_notes_jobs ADD COLUMN retry_at TEXT;
ALTER TABLE release_notes_backfill ADD COLUMN after_tag TEXT;
