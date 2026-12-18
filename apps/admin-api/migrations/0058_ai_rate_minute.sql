-- Per-minute pacing of Workers AI calls shared by every queue consumer (processor
-- captions/model-pace.ts).
--
-- Workers AI limits requests per minute per account and answers "3021: rate limiting:
-- inference request per min rate reached" above it. A bulk import queued hundreds of caption
-- translations at once (prod 2026-12-01), the videos queue scaled its consumers out, and
-- 147 jobs failed on the limit. Each model step now takes a numbered slot in its minute
-- here first, in one upsert; a slot past the minute's share waits for a later minute.
-- Rows older than an hour are deleted by the processor's hourly cron.
CREATE TABLE IF NOT EXISTS ai_rate_minute (
    scope TEXT NOT NULL,                 -- 'caption-translate'
    minute INTEGER NOT NULL,             -- floor(epoch ms / 60000)
    n INTEGER NOT NULL DEFAULT 0,        -- slots taken in that minute (granted or not)
    PRIMARY KEY (scope, minute)
) WITHOUT ROWID;
