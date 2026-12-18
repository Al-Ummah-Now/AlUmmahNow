CREATE TABLE admin_notifications (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL CHECK (category IN ('costs', 'errors', 'contact', 'reports', 'approvals', 'tiers')),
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

CREATE TABLE admin_notification_email (
  user_id TEXT NOT NULL,
  category TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'ar')),

  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  PRIMARY KEY (user_id, category)
);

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
