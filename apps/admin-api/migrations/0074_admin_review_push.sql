-- Admin app alerts about the review queue: something is waiting, and a review the person followed has been decided
-- (shared-types review-alerts.ts). One row per person and kind, made when they first turn it on; none is on by default.
-- The processor sends them as they happen (review-alerts/consumer.ts), so unlike admin_push_alerts there is no "seen".
--
-- sent_at: when the last alert of this kind went out. One an hour.
--
-- Expand-only.
CREATE TABLE admin_review_push (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('review_waiting', 'review_decided')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  sent_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, kind)
) WITHOUT ROWID;

-- Account erasure removes the staff listing from this database.
CREATE TRIGGER admin_review_push_erase_staff AFTER DELETE ON admin_staff
BEGIN
  DELETE FROM admin_review_push WHERE user_id = OLD.user_id;
END;
