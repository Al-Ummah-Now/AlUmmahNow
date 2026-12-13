CREATE TABLE release_notes (
  repo TEXT NOT NULL,
  tag TEXT NOT NULL,
  product TEXT NOT NULL,
  published_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('live', 'rolled-back', 'superseded')),
  payload TEXT NOT NULL,
  editorial TEXT,
  PRIMARY KEY (repo, tag, product)
);
CREATE INDEX release_notes_published ON release_notes (published_at DESC, repo, tag, product);

CREATE TABLE release_notes_jobs (
  id TEXT PRIMARY KEY,
  repo TEXT,
  tag TEXT,
  revision TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'retrying', 'succeeded', 'failed')),
  attempt INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  source TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX release_notes_jobs_updated ON release_notes_jobs (updated_at DESC);
CREATE TABLE release_notes_job_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES release_notes_jobs(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX release_notes_log_job ON release_notes_job_log (job_id, seq DESC);

CREATE TABLE release_notes_backfill (
  repo TEXT PRIMARY KEY,
  page INTEGER NOT NULL
);

DROP TRIGGER admin_notification_report;
DROP TRIGGER admin_notification_erase_staff;
DROP INDEX idx_admin_notifications_created;
DROP INDEX idx_admin_notification_state_id;
ALTER TABLE admin_notification_state RENAME TO notification_state_before_releases;
ALTER TABLE admin_notifications RENAME TO notifications_before_releases;

CREATE TABLE admin_notifications (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL CHECK (category IN ('costs', 'errors', 'contact', 'reports', 'approvals', 'tiers', 'releases')),
  detail TEXT,
  href TEXT NOT NULL,
  recipient TEXT,
  legacy_email INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_admin_notifications_created ON admin_notifications(created_at);

CREATE TABLE admin_notification_state (
  user_id TEXT NOT NULL,
  notification_id INTEGER NOT NULL REFERENCES admin_notifications(seq) ON DELETE CASCADE,
  PRIMARY KEY (user_id, notification_id)
);
CREATE INDEX idx_admin_notification_state_id ON admin_notification_state(notification_id);

INSERT INTO admin_notifications SELECT * FROM notifications_before_releases;
INSERT INTO admin_notification_state SELECT * FROM notification_state_before_releases;
DROP TABLE notification_state_before_releases;
DROP TABLE notifications_before_releases;

-- Reports arrive through both admin-api and the processor.
CREATE TRIGGER admin_notification_report AFTER INSERT ON reports
WHEN NEW.reason <> 'child_safety' AND NEW.status = 'pending'
BEGIN
  INSERT OR IGNORE INTO admin_notifications (event_key, category, href, created_at)
  VALUES ('report:' || NEW.id, 'reports', '/moderation/reports/' || NEW.id,
    strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at));
END;

-- Account erasure already removes the staff listing from this database.
CREATE TRIGGER admin_notification_erase_staff AFTER DELETE ON admin_staff
BEGIN
  DELETE FROM admin_notification_state WHERE user_id = OLD.user_id;
  DELETE FROM admin_notification_email WHERE user_id = OLD.user_id;
  DELETE FROM admin_notifications WHERE recipient = OLD.user_id;
END;
