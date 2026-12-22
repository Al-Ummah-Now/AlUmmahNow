-- Two reviewers never overwrite each other's work (issue #1297; docs/specs/VIDEO-REVIEW.md §6).
--
-- version: goes up each time the review itself changes (its status, decision, escalation or automated result), whoever
--   writes it (admin-api, the processor, an older version of either still running), so a trigger counts it. A decision
--   names the version it was made on. Claims do not count: a reviewer claims after opening the item.
-- claim_expires_at: how long assigned_to holds the review. Rows claimed before this column have none: nobody holds them.
-- deciding_*: a decision being applied at api-videos. It is taken before that call and given back or replaced by the
--   decision after it, so only one decision is ever sent; it lapses by itself if the Worker stops in between.
--
-- Expand-only.

ALTER TABLE content_reviews ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE content_reviews ADD COLUMN claim_expires_at TEXT;
ALTER TABLE content_reviews ADD COLUMN deciding_id TEXT;
ALTER TABLE content_reviews ADD COLUMN deciding_by TEXT;
ALTER TABLE content_reviews ADD COLUMN deciding_until TEXT;

CREATE TRIGGER content_reviews_version AFTER UPDATE OF status, decision, decided_at, escalate, checked_at ON content_reviews
WHEN OLD.status IS NOT NEW.status OR OLD.decision IS NOT NEW.decision OR OLD.decided_at IS NOT NEW.decided_at
  OR OLD.escalate IS NOT NEW.escalate OR OLD.checked_at IS NOT NEW.checked_at
BEGIN
  UPDATE content_reviews SET version = OLD.version + 1 WHERE id = NEW.id;
END;
