-- What people answer about the AI's checks is used again (docs/specs/AI-MODERATION.md §6).
--
-- text_hash: SHA-256 of the kind of item, its id and its normalised text; never the text. The same text of the same item
--   that a person called fine is not flagged a second time. Removed when the author's account is deleted.
-- answered_by_signal: on a check that passed for that reason, the earlier check the person answered.
-- missed_category: on a check that passed, what a person says the AI missed.
-- text_at: when the checked text was written. The parts of one long text share it, so the newest check is known.
--
-- The triggers: an answer about an item under a case keeps no hash, so the item is always asked about again. The database
-- does it, so it also holds while an older version of a worker runs next to a newer one.
--
-- Expand-only.

ALTER TABLE moderation_signals ADD COLUMN text_hash TEXT;
ALTER TABLE moderation_signals ADD COLUMN answered_by_signal TEXT;
ALTER TABLE moderation_signals ADD COLUMN missed_category TEXT;
ALTER TABLE moderation_signals ADD COLUMN text_at TEXT;

CREATE INDEX IF NOT EXISTS idx_modsig_missed ON moderation_signals(missed_category) WHERE missed_category IS NOT NULL;

CREATE TRIGGER moderation_answers_case_added AFTER INSERT ON csam_cases WHEN NEW.item_id IS NOT NULL
BEGIN
  UPDATE moderation_signals SET text_hash = NULL WHERE review_status = 'disagreed' AND NEW.item_id IN (subject_id, parent_id);
END;

CREATE TRIGGER moderation_answers_case_item AFTER UPDATE OF item_id ON csam_cases WHEN NEW.item_id IS NOT NULL
BEGIN
  UPDATE moderation_signals SET text_hash = NULL WHERE review_status = 'disagreed' AND NEW.item_id IN (subject_id, parent_id);
END;

CREATE TRIGGER moderation_answers_under_case AFTER UPDATE OF review_status ON moderation_signals
WHEN NEW.review_status = 'disagreed' AND NEW.text_hash IS NOT NULL
BEGIN
  UPDATE moderation_signals SET text_hash = NULL WHERE id = NEW.id AND EXISTS (
    SELECT 1 FROM csam_cases c WHERE c.item_type IN ('video', 'livestream', 'comment', 'post', 'live_chat') AND c.item_id IN (NEW.subject_id, NEW.parent_id)
  );
END;
