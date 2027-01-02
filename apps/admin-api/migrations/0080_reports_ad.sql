-- Reports of our own ads (wiki AUN-ADS §7; docs/features/ads.md): the report type 'ad'.
-- SQLite cannot alter a CHECK constraint in place, so the table is rebuilt keeping every row, index and trigger
-- (0051 to 0053 did the same).

CREATE TABLE reports_new (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL CHECK (entity_type IN ('video', 'comment', 'channel', 'livestream', 'playlist', 'post', 'live_chat', 'ad')),
    entity_id TEXT NOT NULL,
    reporter_id TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('child_safety', 'inappropriate', 'spam', 'harassment', 'copyright', 'misinformation', 'other')),
    description TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewing', 'resolved', 'dismissed')),
    moderator_id TEXT,
    action TEXT CHECK (action IN ('warning', 'removed', 'banned', 'deleted', 'dismissed')),
    moderator_notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT,
    resolved_at TEXT,
    entity_title TEXT,
    entity_parent_id TEXT,
    channel_id TEXT,
    channel_name TEXT,
    owner_id TEXT,
    owner_name TEXT,
    reporter_name TEXT,
    moderator_name TEXT,
    meta_synced_at TEXT,
    banned_user_id TEXT
);

INSERT INTO reports_new (id, entity_type, entity_id, reporter_id, reason, description, status, moderator_id, action, moderator_notes, created_at, updated_at, resolved_at, entity_title, entity_parent_id, channel_id, channel_name, owner_id, owner_name, reporter_name, moderator_name, meta_synced_at, banned_user_id)
SELECT id, entity_type, entity_id, reporter_id, reason, description, status, moderator_id, action, moderator_notes, created_at, updated_at, resolved_at, entity_title, entity_parent_id, channel_id, channel_name, owner_id, owner_name, reporter_name, moderator_name, meta_synced_at, banned_user_id FROM reports;

DROP TABLE reports;
ALTER TABLE reports_new RENAME TO reports;

-- The indexes of 0001, 0020 and 0051 to 0053
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status);
CREATE INDEX IF NOT EXISTS idx_reports_entity_type ON reports(entity_type);
CREATE INDEX IF NOT EXISTS idx_reports_created_at ON reports(created_at);
CREATE INDEX IF NOT EXISTS idx_reports_reporter_id ON reports(reporter_id);
CREATE INDEX IF NOT EXISTS idx_reports_entity ON reports(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_reports_open_entity ON reports(status, entity_type, entity_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reports_closed ON reports(status, resolved_at);
CREATE INDEX IF NOT EXISTS idx_reports_moderator ON reports(moderator_id, resolved_at);
CREATE INDEX IF NOT EXISTS idx_reports_entity_id ON reports(entity_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_reports_meta ON reports(meta_synced_at);
CREATE INDEX IF NOT EXISTS idx_reports_owner ON reports(owner_id);
CREATE INDEX IF NOT EXISTS idx_reports_banned_user ON reports(banned_user_id) WHERE banned_user_id IS NOT NULL;

-- The moderation page reads its pages in order from these, never the table (ReportsList.ts)
CREATE INDEX IF NOT EXISTS idx_reports_created ON reports(created_at, id);
CREATE INDEX IF NOT EXISTS idx_reports_status_created ON reports(status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_reports_type_created ON reports(entity_type, created_at, id);
CREATE INDEX IF NOT EXISTS idx_reports_reason_created ON reports(reason, created_at, id);
CREATE INDEX IF NOT EXISTS idx_reports_reporter_created ON reports(reporter_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_reports_child_safety_open ON reports(created_at, id) WHERE reason = 'child_safety' AND status IN ('pending', 'reviewing');

-- Reports sent without an account are deleted a year after their decision (lib/moderation/retention.ts)
CREATE INDEX IF NOT EXISTS idx_reports_guest_closed ON reports(resolved_at) WHERE reporter_id = 'guest' AND status IN ('resolved', 'dismissed');

-- Dropped with the old table (0066). Created last: the copied rows notify nobody again
CREATE TRIGGER admin_notification_report AFTER INSERT ON reports
WHEN NEW.reason <> 'child_safety' AND NEW.status = 'pending'
BEGIN
  INSERT OR IGNORE INTO admin_notifications (event_key, category, href, created_at)
  VALUES ('report:' || NEW.id, 'reports', '/moderation/reports/' || NEW.id,
    strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created_at));
END;
