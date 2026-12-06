-- What each caption job's model calls cost so far, in USD (the videos admin's Captions jobs view).
-- The processor reports each step's real spend after settling the caption budget; api-videos adds it.
-- Expand-only: a new column with a default; older jobs read 0.
ALTER TABLE caption_jobs ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0;
