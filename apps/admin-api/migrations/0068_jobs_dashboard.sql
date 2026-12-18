-- Jobs dashboard (docs/admin/JOBS-DASHBOARD.md): every change of a background job in this database, for
-- admin-api to read and delete (lib/jobs-dashboard/project.ts). The triggers write in the source's own
-- transaction, so a change is never lost and a rolled-back one is never seen. They fire on the changes that
-- matter (a state, an attempt, a tenth of progress), not on every write. A row lives for seconds.
--
-- The projection's own tables come first. A trigger only copies columns of the row it fires on; it cannot fail on its own.
-- The last statements put open jobs and those of the last 7 days on the list once.

-- ── The projection ───────────────────────────────────────────────────────
-- One row per job. `scope` keeps child safety work apart everywhere, totals included.
CREATE TABLE job_head (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('admin', 'super')),
  src TEXT NOT NULL,
  pipeline TEXT NOT NULL,
  kind TEXT NOT NULL,
  item_kind TEXT,
  item_id TEXT,
  channel_id TEXT,
  state TEXT NOT NULL,
  phase TEXT,
  reason TEXT,
  generation INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  max_attempts INTEGER,
  attempt_seq INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  run TEXT,
  progress INTEGER,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  queued_ms INTEGER,
  started_ms INTEGER,
  finished_ms INTEGER,
  next_run_ms INTEGER,
  run_cost INTEGER NOT NULL DEFAULT 0,
  spend INTEGER NOT NULL DEFAULT 0,
  counted_gen INTEGER NOT NULL DEFAULT 0,
  ref TEXT,
  ord_at INTEGER NOT NULL,
  ord_seq INTEGER NOT NULL,
  last_eid TEXT NOT NULL
) WITHOUT ROWID;
-- The list, newest change first, under each set of filters (lib/jobs-dashboard/read.ts)
CREATE INDEX idx_job_head_feed ON job_head (scope, updated_ms DESC, id DESC);
CREATE INDEX idx_job_head_pipeline ON job_head (scope, pipeline, updated_ms DESC, id DESC);
-- A state across pipelines is one seek per pipeline that has any (job_gauge says which)
CREATE INDEX idx_job_head_state ON job_head (scope, pipeline, state, updated_ms DESC, id DESC);
CREATE INDEX idx_job_head_channel ON job_head (channel_id, updated_ms DESC, id DESC) WHERE channel_id IS NOT NULL;
CREATE INDEX idx_job_head_item ON job_head (item_id, item_kind) WHERE item_id IS NOT NULL;
-- The longest wait of each pipeline, and the retention sweep
CREATE INDEX idx_job_head_queued ON job_head (scope, pipeline, queued_ms) WHERE queued_ms IS NOT NULL;
CREATE INDEX idx_job_head_finished ON job_head (finished_ms) WHERE finished_ms IS NOT NULL;

CREATE TABLE job_attempt (
  job_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  started_ms INTEGER,
  finished_ms INTEGER,
  PRIMARY KEY (job_id, seq)
) WITHOUT ROWID;

-- The log: what happened, as codes. `eid` makes a repeated change one line.
CREATE TABLE job_event (
  job_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at_ms INTEGER NOT NULL,
  eid TEXT NOT NULL,
  code TEXT NOT NULL,
  phase TEXT,
  reason TEXT,
  progress INTEGER,
  PRIMARY KEY (job_id, seq, at_ms, eid)
) WITHOUT ROWID;

-- How many jobs are in each state now, so a page never counts rows
CREATE TABLE job_gauge (
  scope TEXT NOT NULL,
  pipeline TEXT NOT NULL,
  state TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (scope, pipeline, state)
) WITHOUT ROWID;

-- Runs that ended, by UTC hour (`hour` = Unix ms / 3,600,000)
CREATE TABLE job_hour (
  scope TEXT NOT NULL,
  hour INTEGER NOT NULL,
  pipeline TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, hour, pipeline)
) WITHOUT ROWID;

-- Spend by UTC quarter hour: every time zone's midnight is on one
CREATE TABLE job_spend (
  scope TEXT NOT NULL,
  quarter INTEGER NOT NULL,
  pipeline TEXT NOT NULL,
  micros INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, quarter, pipeline)
) WITHOUT ROWID;

-- The counts follow job_head in the same write, so they cannot drift from it
CREATE TRIGGER job_head_added AFTER INSERT ON job_head
BEGIN
  INSERT INTO job_gauge (scope, pipeline, state, n) VALUES (NEW.scope, NEW.pipeline, NEW.state, 1)
    ON CONFLICT (scope, pipeline, state) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER job_head_moved AFTER UPDATE ON job_head
WHEN OLD.state IS NOT NEW.state OR OLD.pipeline IS NOT NEW.pipeline OR OLD.scope IS NOT NEW.scope
BEGIN
  UPDATE job_gauge SET n = n - 1 WHERE scope = OLD.scope AND pipeline = OLD.pipeline AND state = OLD.state;
  INSERT INTO job_gauge (scope, pipeline, state, n) VALUES (NEW.scope, NEW.pipeline, NEW.state, 1)
    ON CONFLICT (scope, pipeline, state) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER job_head_removed AFTER DELETE ON job_head
BEGIN
  UPDATE job_gauge SET n = n - 1 WHERE scope = OLD.scope AND pipeline = OLD.pipeline AND state = OLD.state;
  DELETE FROM job_attempt WHERE job_id = OLD.id;
  DELETE FROM job_event WHERE job_id = OLD.id;
END;
CREATE TRIGGER job_head_ended_first AFTER INSERT ON job_head WHEN NEW.counted_gen > 0
BEGIN
  INSERT INTO job_hour (scope, hour, pipeline, done, failed)
    VALUES (NEW.scope, NEW.finished_ms / 3600000, NEW.pipeline, NEW.state = 'succeeded', NEW.state <> 'succeeded')
    ON CONFLICT (scope, hour, pipeline) DO UPDATE SET done = done + excluded.done, failed = failed + excluded.failed;
END;
CREATE TRIGGER job_head_ended AFTER UPDATE ON job_head WHEN NEW.counted_gen > OLD.counted_gen
BEGIN
  INSERT INTO job_hour (scope, hour, pipeline, done, failed)
    VALUES (NEW.scope, NEW.finished_ms / 3600000, NEW.pipeline, NEW.state = 'succeeded', NEW.state <> 'succeeded')
    ON CONFLICT (scope, hour, pipeline) DO UPDATE SET done = done + excluded.done, failed = failed + excluded.failed;
END;
CREATE TRIGGER job_head_cost_first AFTER INSERT ON job_head WHEN NEW.spend > 0
BEGIN
  INSERT INTO job_spend (scope, quarter, pipeline, micros) VALUES (NEW.scope, NEW.updated_ms / 900000, NEW.pipeline, NEW.spend)
    ON CONFLICT (scope, quarter, pipeline) DO UPDATE SET micros = micros + excluded.micros;
END;
CREATE TRIGGER job_head_cost AFTER UPDATE ON job_head WHEN NEW.spend > OLD.spend
BEGIN
  INSERT INTO job_spend (scope, quarter, pipeline, micros) VALUES (NEW.scope, NEW.updated_ms / 900000, NEW.pipeline, NEW.spend - OLD.spend)
    ON CONFLICT (scope, quarter, pipeline) DO UPDATE SET micros = micros + excluded.micros;
END;

-- When each outbox was last read to its end
CREATE TABLE job_source (
  name TEXT PRIMARY KEY,
  read_ms INTEGER NOT NULL,
  error TEXT
) WITHOUT ROWID;

-- Changes that could not be applied, kept for a person (the queue gave them up)
CREATE TABLE job_quarantine (
  id TEXT PRIMARY KEY,
  message TEXT NOT NULL,
  at_ms INTEGER NOT NULL
) WITHOUT ROWID;

-- Retry and Cancel: asked for here, carried out by the jobs queue
CREATE TABLE job_command (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_email TEXT,
  idem_key TEXT NOT NULL,
  job_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('retry', 'cancel')),
  generation INTEGER NOT NULL,
  roles TEXT NOT NULL,
  bulk_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'rejected', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE UNIQUE INDEX idx_job_command_key ON job_command (actor_id, idem_key);
CREATE INDEX idx_job_command_job ON job_command (job_id, created_ms DESC);
CREATE INDEX idx_job_command_bulk ON job_command (bulk_id, state) WHERE bulk_id IS NOT NULL;
CREATE INDEX idx_job_command_due ON job_command (updated_ms) WHERE state IN ('queued', 'running');
CREATE INDEX idx_job_command_age ON job_command (created_ms);

-- Retry all failed: one pipeline, the failures there were when it was asked for
CREATE TABLE job_bulk (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_email TEXT,
  roles TEXT NOT NULL,
  pipeline TEXT NOT NULL,
  channel_id TEXT,
  from_ms INTEGER,
  cutoff_ms INTEGER NOT NULL,
  total INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('preview', 'queued', 'running', 'done', 'failed')),
  cursor TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_job_bulk_age ON job_bulk (created_ms);
CREATE INDEX idx_job_bulk_actor ON job_bulk (actor_id);

-- ── This database's own jobs ─────────────────────────────────────────────
CREATE TABLE job_outbox (
  seq INTEGER PRIMARY KEY,
  src TEXT NOT NULL,
  id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('u', 'd')),
  snap TEXT,
  at INTEGER NOT NULL
);

-- release_note
CREATE TRIGGER job_outbox_release_note_added AFTER INSERT ON release_notes_jobs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('release_note', NEW.id, 'u', json_object(
    'repo', NEW.repo, 'tag', NEW.tag, 'state', NEW.state, 'attempt', NEW.attempt, 'reason', substr(NEW.reason, 1, 200), 'updated_at', NEW.updated_at,
    'retry_at', NEW.retry_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_release_note_changed AFTER UPDATE ON release_notes_jobs
WHEN OLD.state IS NOT NEW.state OR OLD.attempt IS NOT NEW.attempt
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('release_note', NEW.id, 'u', json_object(
    'repo', NEW.repo, 'tag', NEW.tag, 'state', NEW.state, 'attempt', NEW.attempt, 'reason', substr(NEW.reason, 1, 200), 'updated_at', NEW.updated_at,
    'retry_at', NEW.retry_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- purge
CREATE TRIGGER job_outbox_purge_added AFTER INSERT ON retention_purge_runs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('purge', NEW.id, 'u', json_object(
    'status', NEW.status, 'step', NEW.step, 'steps_done', NEW.steps_done, 'steps_total', NEW.steps_total, 'error', substr(NEW.error, 1, 200),
    'started_at', NEW.started_at, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at, 'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_purge_changed AFTER UPDATE ON retention_purge_runs
WHEN OLD.status IS NOT NEW.status OR OLD.step IS NOT NEW.step
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('purge', NEW.id, 'u', json_object(
    'status', NEW.status, 'step', NEW.step, 'steps_done', NEW.steps_done, 'steps_total', NEW.steps_total, 'error', substr(NEW.error, 1, 200),
    'started_at', NEW.started_at, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at, 'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- newsletter
CREATE TRIGGER job_outbox_newsletter_changed AFTER UPDATE ON newsletter_issues
WHEN (NEW.status <> 'draft' OR OLD.status = 'sending') AND (OLD.status IS NOT NEW.status OR OLD.fanned_out_at IS NOT NEW.fanned_out_at)
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('newsletter', NEW.id, 'u', json_object(
    'status', NEW.status, 'send_started_at', NEW.send_started_at, 'fanned_out_at', NEW.fanned_out_at, 'updated_at', NEW.updated_at,
    'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- newsletter_mail: one job for a newsletter's failed emails, never an address
CREATE TRIGGER job_outbox_newsletter_mail_changed AFTER UPDATE ON newsletter_deliveries
WHEN OLD.status IS NOT NEW.status AND (NEW.status = 'failed' OR OLD.status = 'failed')
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('newsletter_mail', NEW.issue_id, 'u', json_object(
    'failing', EXISTS (SELECT 1 FROM newsletter_deliveries WHERE issue_id = NEW.issue_id AND status = 'failed'), 'error', substr(NEW.error, 1, 200),
    'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- contact_notify
CREATE TRIGGER job_outbox_contact_notify_added AFTER INSERT ON contact_messages WHEN NEW.notify_status IS NOT NULL
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('contact_notify', NEW.id, 'u', json_object(
    'status', NEW.notify_status, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_contact_notify_changed AFTER UPDATE ON contact_messages
WHEN OLD.notify_status IS NOT NEW.notify_status
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('contact_notify', NEW.id, 'u', json_object(
    'status', NEW.notify_status, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_contact_notify_removed AFTER DELETE ON contact_messages WHEN OLD.notify_status IS NOT NULL
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('contact_notify', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- contact_ack
CREATE TRIGGER job_outbox_contact_ack_added AFTER INSERT ON contact_messages WHEN NEW.ack_status IS NOT NULL
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('contact_ack', NEW.id, 'u', json_object(
    'status', NEW.ack_status, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_contact_ack_changed AFTER UPDATE ON contact_messages
WHEN OLD.ack_status IS NOT NEW.ack_status
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('contact_ack', NEW.id, 'u', json_object(
    'status', NEW.ack_status, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_contact_ack_removed AFTER DELETE ON contact_messages WHEN OLD.ack_status IS NOT NULL
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('contact_ack', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- contact_reply
CREATE TRIGGER job_outbox_contact_reply_added AFTER INSERT ON contact_notes WHEN NEW.email_status IS NOT NULL
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('contact_reply', NEW.id, 'u', json_object(
    'message_id', NEW.message_id, 'status', NEW.email_status, 'error', substr(NEW.email_error, 1, 200), 'created_at', NEW.created_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_contact_reply_changed AFTER UPDATE ON contact_notes
WHEN OLD.email_status IS NOT NEW.email_status
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('contact_reply', NEW.id, 'u', json_object(
    'message_id', NEW.message_id, 'status', NEW.email_status, 'error', substr(NEW.email_error, 1, 200), 'created_at', NEW.created_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_contact_reply_removed AFTER DELETE ON contact_notes WHEN OLD.email_status IS NOT NULL
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('contact_reply', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- review: the check, not the decision
CREATE TRIGGER job_outbox_review_added AFTER INSERT ON content_reviews WHEN NEW.status = 'checking'
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('review', NEW.id, 'u', json_object(
    'subject_type', NEW.subject_type, 'subject_id', NEW.subject_id, 'channel_id', NEW.channel_id, 'status', NEW.status, 'hold_cause', NEW.hold_cause,
    'escalate', NEW.escalate, 'cost_usd', NEW.cost_usd, 'created_at', NEW.created_at, 'checked_at', NEW.checked_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_review_changed AFTER UPDATE ON content_reviews
WHEN (OLD.status = 'checking') IS NOT (NEW.status = 'checking')
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('review', NEW.id, 'u', json_object(
    'subject_type', NEW.subject_type, 'subject_id', NEW.subject_id, 'channel_id', NEW.channel_id, 'status', NEW.status, 'hold_cause', NEW.hold_cause,
    'escalate', NEW.escalate, 'cost_usd', NEW.cost_usd, 'created_at', NEW.created_at, 'checked_at', NEW.checked_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_review_removed AFTER DELETE ON content_reviews
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('review', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- auth_request
CREATE TRIGGER job_outbox_auth_request_added AFTER INSERT ON auth_moderation_requests
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('auth_request', NEW.id, 'u', json_object(
    'status', NEW.delivery_status, 'attempts', NEW.delivery_attempts, 'error', substr(NEW.delivery_error, 1, 200), 'created_at', NEW.created_at,
    'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_auth_request_changed AFTER UPDATE ON auth_moderation_requests
WHEN OLD.delivery_status IS NOT NEW.delivery_status OR OLD.delivery_attempts IS NOT NEW.delivery_attempts
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('auth_request', NEW.id, 'u', json_object(
    'status', NEW.delivery_status, 'attempts', NEW.delivery_attempts, 'error', substr(NEW.delivery_error, 1, 200), 'created_at', NEW.created_at,
    'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_auth_request_removed AFTER DELETE ON auth_moderation_requests
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('auth_request', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- import_file: a file's failure and how it ended
CREATE TRIGGER job_outbox_import_file_changed AFTER UPDATE ON import_items
WHEN OLD.state IS NOT NEW.state AND (NEW.state = 'failed' OR OLD.state = 'failed')
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('import_file', NEW.id, 'u', json_object(
    'batch_id', NEW.batch_id, 'channel_id', NEW.channel_id, 'video_id', NEW.video_id, 'state', NEW.state, 'error', substr(NEW.error, 1, 200),
    'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_import_file_removed AFTER DELETE ON import_items WHEN OLD.state = 'failed'
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('import_file', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- Once: what is open, and the last 7 days
INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'release_note', t.id, 'u', json_object(
    'repo', t.repo, 'tag', t.tag, 'state', t.state, 'attempt', t.attempt, 'reason', substr(t.reason, 1, 200), 'updated_at', t.updated_at,
    'retry_at', t.retry_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM release_notes_jobs AS t WHERE t.state <> 'succeeded' OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'purge', t.id, 'u', json_object(
    'status', t.status, 'step', t.step, 'steps_done', t.steps_done, 'steps_total', t.steps_total, 'error', substr(t.error, 1, 200),
    'started_at', t.started_at, 'created_at', t.created_at, 'updated_at', t.updated_at, 'finished_at', t.finished_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM retention_purge_runs AS t WHERE t.status <> 'succeeded' OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'newsletter', t.id, 'u', json_object(
    'status', t.status, 'send_started_at', t.send_started_at, 'fanned_out_at', t.fanned_out_at, 'updated_at', t.updated_at,
    'finished_at', t.finished_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM newsletter_issues AS t WHERE t.status = 'sending' OR t.finished_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'contact_notify', t.id, 'u', json_object(
    'status', t.notify_status, 'created_at', t.created_at, 'updated_at', t.updated_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM contact_messages AS t WHERE t.notify_status IN ('queued', 'failed');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'contact_ack', t.id, 'u', json_object(
    'status', t.ack_status, 'created_at', t.created_at, 'updated_at', t.updated_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM contact_messages AS t WHERE t.ack_status IN ('queued', 'failed');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'contact_reply', t.id, 'u', json_object(
    'message_id', t.message_id, 'status', t.email_status, 'error', substr(t.email_error, 1, 200), 'created_at', t.created_at
  ), CAST(unixepoch(t.created_at, 'subsec') * 1000 AS INTEGER)
FROM contact_notes AS t WHERE t.email_status IN ('queued', 'failed');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'review', t.id, 'u', json_object(
    'subject_type', t.subject_type, 'subject_id', t.subject_id, 'channel_id', t.channel_id, 'status', t.status, 'hold_cause', t.hold_cause,
    'escalate', t.escalate, 'cost_usd', t.cost_usd, 'created_at', t.created_at, 'checked_at', t.checked_at, 'updated_at', t.updated_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM content_reviews AS t WHERE t.status = 'checking' OR (t.hold_cause = 'check_failed' AND t.status = 'in_review') OR t.checked_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'auth_request', t.id, 'u', json_object(
    'status', t.delivery_status, 'attempts', t.delivery_attempts, 'error', substr(t.delivery_error, 1, 200), 'created_at', t.created_at,
    'updated_at', t.updated_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM auth_moderation_requests AS t WHERE t.delivery_status <> 'sent';

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'import_file', t.id, 'u', json_object(
    'batch_id', t.batch_id, 'channel_id', t.channel_id, 'video_id', t.video_id, 'state', t.state, 'error', substr(t.error, 1, 200),
    'created_at', t.created_at, 'updated_at', t.updated_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM import_items AS t WHERE t.state = 'failed';
