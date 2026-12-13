-- Jobs dashboard (docs/admin/JOBS-DASHBOARD.md): every change of a background job in this database, for
-- admin-api to read and delete (lib/jobs-dashboard/project.ts). The triggers write in the source's own
-- transaction, so a change is never lost and a rolled-back one is never seen. They fire on the changes that
-- matter (a state, an attempt, a tenth of progress), not on every write. A row lives for seconds.
--
-- A trigger only copies columns of the row it fires on; it cannot fail on its own.
-- The last statements put open jobs and those of the last 7 days on the list once.

CREATE TABLE job_outbox (
  seq INTEGER PRIMARY KEY,
  src TEXT NOT NULL,
  id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('u', 'd')),
  snap TEXT,
  at INTEGER NOT NULL
);

-- probe
CREATE TRIGGER job_outbox_probe_added AFTER INSERT ON component_state
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('probe', NEW.component, 'u', json_object(
    'state', NEW.state, 'raw', NEW.raw, 'checked_at', NEW.checked_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_probe_changed AFTER UPDATE ON component_state
WHEN OLD.state IS NOT NEW.state OR (OLD.raw = 'unknown') IS NOT (NEW.raw = 'unknown')
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('probe', NEW.component, 'u', json_object(
    'state', NEW.state, 'raw', NEW.raw, 'checked_at', NEW.checked_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- incident
CREATE TRIGGER job_outbox_incident_added AFTER INSERT ON notifications
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('incident', NEW.id, 'u', json_object(
    'incident_id', NEW.incident_id, 'created_at', NEW.created_at, 'fanned_out_at', NEW.fanned_out_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_incident_changed AFTER UPDATE ON notifications
WHEN OLD.fanned_out_at IS NOT NEW.fanned_out_at
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('incident', NEW.id, 'u', json_object(
    'incident_id', NEW.incident_id, 'created_at', NEW.created_at, 'fanned_out_at', NEW.fanned_out_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- incident_mail: one job for an update's failed messages, never a subscriber
CREATE TRIGGER job_outbox_incident_mail_changed AFTER UPDATE ON deliveries
WHEN OLD.status IS NOT NEW.status AND (NEW.status = 'failed' OR OLD.status = 'failed')
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('incident_mail', NEW.notification_id, 'u', json_object(
    'incident_id', (SELECT incident_id FROM notifications WHERE id = NEW.notification_id),
    'failing', EXISTS (SELECT 1 FROM deliveries WHERE notification_id = NEW.notification_id AND status = 'failed'),
    'error', substr(NEW.error, 1, 200), 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- Once: what is open, and the last 7 days
INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'probe', t.component, 'u', json_object(
    'state', t.state, 'raw', t.raw, 'checked_at', t.checked_at
  ), CAST(unixepoch(t.checked_at, 'subsec') * 1000 AS INTEGER)
FROM component_state AS t WHERE 1 = 1;

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'incident', t.id, 'u', json_object(
    'incident_id', t.incident_id, 'created_at', t.created_at, 'fanned_out_at', t.fanned_out_at
  ), CAST(unixepoch(t.created_at, 'subsec') * 1000 AS INTEGER)
FROM notifications AS t WHERE t.fanned_out_at IS NULL OR t.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');
