-- Admin app alerts about the queues other than video review (lib/admin-push-alerts.ts). One row per person and kind,
-- made when they first turn it on; none is on by default.
--
-- seen: how far this person has been told, in the kind's own terms (the newest report, the parts of the site that were
--   down, ...). Only what is past it is news.
-- sent_at: when the last alert of this kind went out. One an hour, except about the site.
--
-- Expand-only.
CREATE TABLE admin_push_alerts (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('overdue_reports', 'site_down', 'costs', 'approvals')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  seen TEXT NOT NULL DEFAULT '',
  sent_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, kind)
) WITHOUT ROWID;

-- Account erasure removes the staff listing from this database.
CREATE TRIGGER admin_push_alerts_erase_staff AFTER DELETE ON admin_staff
BEGIN
  DELETE FROM admin_push_alerts WHERE user_id = OLD.user_id;
END;
