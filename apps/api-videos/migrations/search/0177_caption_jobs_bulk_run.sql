-- bulk_run: a person started this job together with others ("Transcribe videos without captions" on
-- several videos or a whole channel, lib/captions/bulk-transcribe.ts). Its `origin` stays 'person', so
-- older code reads it as before; shared-types captionJobOriginSql calls it 'bulk'. The processor lets
-- these jobs spend the caption budget after jobs started one at a time and before automatic and
-- imported ones, in turn between creators (captions/budget-order.ts).
-- Expand-only: a column with a default. Jobs of runs started before it count as started one at a time.
ALTER TABLE caption_jobs ADD COLUMN bulk_run INTEGER NOT NULL DEFAULT 0;

-- When each creator last had a bulk job done: whose turn is next
CREATE INDEX IF NOT EXISTS idx_caption_jobs_bulk_turn ON caption_jobs (subject_id, finished_at) WHERE bulk_run = 1;
