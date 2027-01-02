-- When the owner who asked about a picture or video hears what was decided (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md
-- §Corrections): once the time for an undo is over. Missing: nobody is to be told. Expand-only: two new columns.
ALTER TABLE blur_cases ADD COLUMN tell_at INTEGER;
-- { seen: who was shown in a video before what is not told yet, failed: how often in a row it could not be sent, told: { what, at }: what an owner was told last, and when that had been decided }
ALTER TABLE blur_cases ADD COLUMN tell_json TEXT;
CREATE INDEX IF NOT EXISTS idx_blur_cases_tell ON blur_cases (tell_at) WHERE tell_at IS NOT NULL;
