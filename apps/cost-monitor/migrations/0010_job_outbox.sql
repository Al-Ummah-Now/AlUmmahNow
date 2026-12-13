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

-- cost
CREATE TRIGGER job_outbox_cost_added AFTER INSERT ON cost_job_progress
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('cost', NEW.id, 'u', json_object(
    'job', NEW.job, 'day', NEW.day, 'status', NEW.status, 'done', NEW.done, 'total', NEW.total, 'attempts', NEW.attempts,
    'detail', substr(NEW.detail, 1, 200), 'queued_at', NEW.queued_at, 'started_at', NEW.started_at, 'finished_at', NEW.finished_at,
    'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_cost_changed AFTER UPDATE ON cost_job_progress
WHEN OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts
  OR (NEW.total > 0 AND OLD.done * 10 / NEW.total IS NOT NEW.done * 10 / NEW.total)
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('cost', NEW.id, 'u', json_object(
    'job', NEW.job, 'day', NEW.day, 'status', NEW.status, 'done', NEW.done, 'total', NEW.total, 'attempts', NEW.attempts,
    'detail', substr(NEW.detail, 1, 200), 'queued_at', NEW.queued_at, 'started_at', NEW.started_at, 'finished_at', NEW.finished_at,
    'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- cost_mail
CREATE TRIGGER job_outbox_cost_mail_added AFTER INSERT ON cost_alert_deliveries
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('cost_mail', NEW.fingerprint || '|' || NEW.user_id, 'u', json_object(
    'fingerprint', NEW.fingerprint, 'user_id', NEW.user_id, 'status', NEW.status, 'error', substr(NEW.error, 1, 200), 'created_at', NEW.created_at,
    'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_cost_mail_changed AFTER UPDATE ON cost_alert_deliveries
WHEN OLD.status IS NOT NEW.status
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('cost_mail', NEW.fingerprint || '|' || NEW.user_id, 'u', json_object(
    'fingerprint', NEW.fingerprint, 'user_id', NEW.user_id, 'status', NEW.status, 'error', substr(NEW.error, 1, 200), 'created_at', NEW.created_at,
    'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- Once: what is open, and the last 7 days
INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'cost', t.id, 'u', json_object(
    'job', t.job, 'day', t.day, 'status', t.status, 'done', t.done, 'total', t.total, 'attempts', t.attempts, 'detail', substr(t.detail, 1, 200),
    'queued_at', t.queued_at, 'started_at', t.started_at, 'finished_at', t.finished_at, 'updated_at', t.updated_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM cost_job_progress AS t WHERE t.status NOT IN ('ok', 'skipped') OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'cost_mail', t.fingerprint || '|' || t.user_id, 'u', json_object(
    'fingerprint', t.fingerprint, 'user_id', t.user_id, 'status', t.status, 'error', substr(t.error, 1, 200), 'created_at', t.created_at,
    'updated_at', t.updated_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM cost_alert_deliveries AS t WHERE t.status IN ('queued', 'failed');
