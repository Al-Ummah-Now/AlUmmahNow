-- What people answer about the AI's checks is used again (docs/specs/AI-MODERATION.md §6).
--
-- text_hash: SHA-256 of the kind of item, its id and its normalised text; never the text. The same text of the same item
--   that a person called fine is not flagged a second time. Removed when the author's account is deleted.
-- answered_by_signal: on a check that passed for that reason, the earlier check the person answered.
-- missed_category: on a check that passed, what a person says the AI missed.
--
-- Expand-only.

ALTER TABLE moderation_signals ADD COLUMN text_hash TEXT;
ALTER TABLE moderation_signals ADD COLUMN answered_by_signal TEXT;
ALTER TABLE moderation_signals ADD COLUMN missed_category TEXT;

CREATE INDEX IF NOT EXISTS idx_modsig_missed ON moderation_signals(missed_category) WHERE missed_category IS NOT NULL;
