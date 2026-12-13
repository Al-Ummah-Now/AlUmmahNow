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

-- admin
CREATE TRIGGER job_outbox_admin_added AFTER INSERT ON admin_jobs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('admin', NEW.id, 'u', json_object(
    'kind', NEW.kind, 'target_kind', NEW.target_kind, 'target_id', NEW.target_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'last_error', substr(NEW.last_error, 1, 200), 'next_run_at', NEW.next_run_at, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
-- A target that changes is an erased account's: the projection drops that job
CREATE TRIGGER job_outbox_admin_changed AFTER UPDATE ON admin_jobs
WHEN OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts OR OLD.next_run_at IS NOT NEW.next_run_at OR OLD.target_id IS NOT NEW.target_id
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('admin', NEW.id, 'u', json_object(
    'kind', NEW.kind, 'target_kind', NEW.target_kind, 'target_id', NEW.target_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'last_error', substr(NEW.last_error, 1, 200), 'next_run_at', NEW.next_run_at, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_admin_removed AFTER DELETE ON admin_jobs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('admin', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- transcode
CREATE TRIGGER job_outbox_transcode_added AFTER INSERT ON media_jobs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('transcode', NEW.video_id, 'u', json_object(
    'job_id', NEW.job_id, 'status', NEW.status, 'attempts', NEW.attempts, 'error', substr(NEW.error, 1, 200),
    'channel_id', (SELECT channel_id FROM content_ownership WHERE kind = 'video' AND id = NEW.video_id), 'queued_at', NEW.queued_at,
    'started_at', NEW.started_at, 'ready_at', NEW.ready_at, 'failed_at', NEW.failed_at, 'container_seconds', NEW.container_seconds,
    'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_transcode_changed AFTER UPDATE ON media_jobs
WHEN OLD.status IS NOT NEW.status OR OLD.job_id IS NOT NEW.job_id OR OLD.attempts IS NOT NEW.attempts
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('transcode', NEW.video_id, 'u', json_object(
    'job_id', NEW.job_id, 'status', NEW.status, 'attempts', NEW.attempts, 'error', substr(NEW.error, 1, 200),
    'channel_id', (SELECT channel_id FROM content_ownership WHERE kind = 'video' AND id = NEW.video_id), 'queued_at', NEW.queued_at,
    'started_at', NEW.started_at, 'ready_at', NEW.ready_at, 'failed_at', NEW.failed_at, 'container_seconds', NEW.container_seconds,
    'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_transcode_removed AFTER DELETE ON media_jobs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('transcode', OLD.video_id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- removal
CREATE TRIGGER job_outbox_removal_added AFTER INSERT ON media_bunny_removals
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('removal', NEW.video_id, 'u', json_object(
    'status', NEW.status, 'attempts', NEW.attempts, 'error', substr(NEW.error, 1, 200),
    'channel_id', (SELECT channel_id FROM content_ownership WHERE kind = 'video' AND id = NEW.video_id), 'scheduled_at', NEW.scheduled_at,
    'delete_after', NEW.delete_after, 'removed_at', NEW.removed_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_removal_changed AFTER UPDATE ON media_bunny_removals
WHEN OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('removal', NEW.video_id, 'u', json_object(
    'status', NEW.status, 'attempts', NEW.attempts, 'error', substr(NEW.error, 1, 200),
    'channel_id', (SELECT channel_id FROM content_ownership WHERE kind = 'video' AND id = NEW.video_id), 'scheduled_at', NEW.scheduled_at,
    'delete_after', NEW.delete_after, 'removed_at', NEW.removed_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_removal_removed AFTER DELETE ON media_bunny_removals
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('removal', OLD.video_id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- backfill
CREATE TRIGGER job_outbox_backfill_added AFTER INSERT ON media_backfill_runs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('backfill', NEW.id, 'u', json_object(
    'status', NEW.status, 'stop_reason', substr(NEW.stop_reason, 1, 200), 'started_at', NEW.started_at, 'created_at', NEW.created_at,
    'updated_at', NEW.updated_at, 'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_backfill_changed AFTER UPDATE ON media_backfill_runs
WHEN OLD.status IS NOT NEW.status
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('backfill', NEW.id, 'u', json_object(
    'status', NEW.status, 'stop_reason', substr(NEW.stop_reason, 1, 200), 'started_at', NEW.started_at, 'created_at', NEW.created_at,
    'updated_at', NEW.updated_at, 'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- caption
CREATE TRIGGER job_outbox_caption_added AFTER INSERT ON caption_jobs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('caption', NEW.id, 'u', json_object(
    'kind', NEW.kind, 'video_id', NEW.video_id, 'channel_id', NEW.channel_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'error', substr(NEW.error, 1, 200), 'progress_done', NEW.progress_done, 'progress_total', NEW.progress_total, 'cost_usd', NEW.cost_usd,
    'created_at', NEW.created_at, 'updated_at', NEW.updated_at, 'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_caption_changed AFTER UPDATE ON caption_jobs
WHEN OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts
  OR (NEW.progress_total > 0 AND OLD.progress_done * 10 / NEW.progress_total IS NOT NEW.progress_done * 10 / NEW.progress_total)
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('caption', NEW.id, 'u', json_object(
    'kind', NEW.kind, 'video_id', NEW.video_id, 'channel_id', NEW.channel_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'error', substr(NEW.error, 1, 200), 'progress_done', NEW.progress_done, 'progress_total', NEW.progress_total, 'cost_usd', NEW.cost_usd,
    'created_at', NEW.created_at, 'updated_at', NEW.updated_at, 'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_caption_removed AFTER DELETE ON caption_jobs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('caption', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- short_run
CREATE TRIGGER job_outbox_short_run_added AFTER INSERT ON short_suggestion_runs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('short_run', NEW.id, 'u', json_object(
    'video_id', NEW.video_id, 'channel_id', NEW.channel_id, 'status', NEW.status, 'round', NEW.round, 'attempt', NEW.attempt,
    'error', substr(NEW.error, 1, 200), 'neurons_used', NEW.neurons_used, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'completed_at', NEW.completed_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_short_run_changed AFTER UPDATE ON short_suggestion_runs
WHEN OLD.status IS NOT NEW.status OR OLD.round IS NOT NEW.round OR OLD.attempt IS NOT NEW.attempt
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('short_run', NEW.id, 'u', json_object(
    'video_id', NEW.video_id, 'channel_id', NEW.channel_id, 'status', NEW.status, 'round', NEW.round, 'attempt', NEW.attempt,
    'error', substr(NEW.error, 1, 200), 'neurons_used', NEW.neurons_used, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'completed_at', NEW.completed_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_short_run_removed AFTER DELETE ON short_suggestion_runs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('short_run', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- short_extract
CREATE TRIGGER job_outbox_short_extract_added AFTER INSERT ON short_extractions
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('short_extract', NEW.id, 'u', json_object(
    'source_video_id', NEW.source_video_id, 'target_video_id', NEW.target_video_id, 'channel_id', NEW.channel_id, 'status', NEW.status,
    'progress', NEW.progress, 'run_id', NEW.run_id, 'error', substr(NEW.error, 1, 200), 'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_short_extract_changed AFTER UPDATE ON short_extractions
WHEN OLD.status IS NOT NEW.status OR OLD.run_id IS NOT NEW.run_id
  OR OLD.progress / 10 IS NOT NEW.progress / 10
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('short_extract', NEW.id, 'u', json_object(
    'source_video_id', NEW.source_video_id, 'target_video_id', NEW.target_video_id, 'channel_id', NEW.channel_id, 'status', NEW.status,
    'progress', NEW.progress, 'run_id', NEW.run_id, 'error', substr(NEW.error, 1, 200), 'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_short_extract_removed AFTER DELETE ON short_extractions
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('short_extract', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- youtube
CREATE TRIGGER job_outbox_youtube_added AFTER INSERT ON yt_imports
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('youtube', NEW.id, 'u', json_object(
    'channel_id', NEW.channel_id, 'status', NEW.status, 'error', substr(NEW.error, 1, 200), 'created_at', NEW.created_at,
    'updated_at', NEW.updated_at, 'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_youtube_changed AFTER UPDATE ON yt_imports
WHEN OLD.status IS NOT NEW.status
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('youtube', NEW.id, 'u', json_object(
    'channel_id', NEW.channel_id, 'status', NEW.status, 'error', substr(NEW.error, 1, 200), 'created_at', NEW.created_at,
    'updated_at', NEW.updated_at, 'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_youtube_removed AFTER DELETE ON yt_imports
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('youtube', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- pull: never the address the file comes from
CREATE TRIGGER job_outbox_pull_added AFTER INSERT ON video_pull_jobs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('pull', NEW.video_id, 'u', json_object(
    'channel_id', NEW.channel_id, 'status', NEW.status, 'attempts', NEW.attempts, 'error_code', NEW.error_code, 'stored', NEW.stored,
    'bytes', NEW.bytes, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_pull_changed AFTER UPDATE ON video_pull_jobs
WHEN OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts
  OR (NEW.bytes > 0 AND OLD.stored * 10 / NEW.bytes IS NOT NEW.stored * 10 / NEW.bytes)
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('pull', NEW.video_id, 'u', json_object(
    'channel_id', NEW.channel_id, 'status', NEW.status, 'attempts', NEW.attempts, 'error_code', NEW.error_code, 'stored', NEW.stored,
    'bytes', NEW.bytes, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_pull_removed AFTER DELETE ON video_pull_jobs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('pull', OLD.video_id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- social_post
CREATE TRIGGER job_outbox_social_post_added AFTER INSERT ON social_deliveries
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('social_post', NEW.id, 'u', json_object(
    'channel_id', NEW.channel_id, 'event', NEW.event, 'entity_id', NEW.entity_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'last_error', substr(NEW.last_error, 1, 200), 'cost_micros', NEW.cost_micros, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'sent_at', NEW.sent_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_social_post_changed AFTER UPDATE ON social_deliveries
WHEN OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('social_post', NEW.id, 'u', json_object(
    'channel_id', NEW.channel_id, 'event', NEW.event, 'entity_id', NEW.entity_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'last_error', substr(NEW.last_error, 1, 200), 'cost_micros', NEW.cost_micros, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'sent_at', NEW.sent_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_social_post_removed AFTER DELETE ON social_deliveries
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('social_post', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- social_webhook
CREATE TRIGGER job_outbox_social_webhook_added AFTER INSERT ON social_webhook_deliveries
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('social_webhook', NEW.id, 'u', json_object(
    'channel_id', NEW.channel_id, 'event', NEW.event, 'entity_id', NEW.entity_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'last_error', substr(NEW.last_error, 1, 200), 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_social_webhook_changed AFTER UPDATE ON social_webhook_deliveries
WHEN OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('social_webhook', NEW.id, 'u', json_object(
    'channel_id', NEW.channel_id, 'event', NEW.event, 'entity_id', NEW.entity_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'last_error', substr(NEW.last_error, 1, 200), 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_social_webhook_removed AFTER DELETE ON social_webhook_deliveries
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('social_webhook', OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- account_event: never whose account it is
CREATE TRIGGER job_outbox_account_event_added AFTER INSERT ON account_events_received
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('account_event', NEW.jti, 'u', json_object(
    'type', NEW.type, 'status', NEW.status, 'error', substr(NEW.error, 1, 200), 'received_at', NEW.received_at, 'settled_at', NEW.settled_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_account_event_changed AFTER UPDATE ON account_events_received
WHEN OLD.status IS NOT NEW.status
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('account_event', NEW.jti, 'u', json_object(
    'type', NEW.type, 'status', NEW.status, 'error', substr(NEW.error, 1, 200), 'received_at', NEW.received_at, 'settled_at', NEW.settled_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- index_repair
CREATE TRIGGER job_outbox_index_repair_added AFTER INSERT ON index_repairs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('index_repair', NEW.entity || ':' || NEW.id, 'u', json_object(
    'entity', NEW.entity, 'object_id', NEW.id, 'status', NEW.status, 'attempts', NEW.attempts, 'reason', NEW.reason,
    'last_error', substr(NEW.last_error, 1, 200), 'next_attempt_at', NEW.next_attempt_at, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_index_repair_changed AFTER UPDATE ON index_repairs
WHEN OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('index_repair', NEW.entity || ':' || NEW.id, 'u', json_object(
    'entity', NEW.entity, 'object_id', NEW.id, 'status', NEW.status, 'attempts', NEW.attempts, 'reason', NEW.reason,
    'last_error', substr(NEW.last_error, 1, 200), 'next_attempt_at', NEW.next_attempt_at, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_index_repair_removed AFTER DELETE ON index_repairs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('index_repair', OLD.entity || ':' || OLD.id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- category
CREATE TRIGGER job_outbox_category_added AFTER INSERT ON category_suggestions
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('category', NEW.subject_id, 'u', json_object(
    'subject_type', NEW.subject_type, 'channel_id', NEW.channel_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'last_error', substr(NEW.last_error, 1, 200), 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_category_changed AFTER UPDATE ON category_suggestions
WHEN OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('category', NEW.subject_id, 'u', json_object(
    'subject_type', NEW.subject_type, 'channel_id', NEW.channel_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'last_error', substr(NEW.last_error, 1, 200), 'created_at', NEW.created_at, 'updated_at', NEW.updated_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER job_outbox_category_removed AFTER DELETE ON category_suggestions
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('category', OLD.subject_id, 'd', NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- Once: what is open, and the last 7 days
INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'admin', t.id, 'u', json_object(
    'kind', t.kind, 'target_kind', t.target_kind, 'target_id', t.target_id, 'status', t.status, 'attempts', t.attempts,
    'last_error', substr(t.last_error, 1, 200), 'next_run_at', t.next_run_at, 'created_at', t.created_at, 'updated_at', t.updated_at,
    'finished_at', t.finished_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM admin_jobs AS t WHERE t.status IN ('queued', 'running', 'retrying', 'failed') OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'transcode', t.video_id, 'u', json_object(
    'job_id', t.job_id, 'status', t.status, 'attempts', t.attempts, 'error', substr(t.error, 1, 200),
    'channel_id', (SELECT channel_id FROM content_ownership WHERE kind = 'video' AND id = t.video_id), 'queued_at', t.queued_at,
    'started_at', t.started_at, 'ready_at', t.ready_at, 'failed_at', t.failed_at, 'container_seconds', t.container_seconds, 'updated_at', t.updated_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM media_jobs AS t WHERE t.status IN ('queued', 'transcoding', 'failed') OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'removal', t.video_id, 'u', json_object(
    'status', t.status, 'attempts', t.attempts, 'error', substr(t.error, 1, 200),
    'channel_id', (SELECT channel_id FROM content_ownership WHERE kind = 'video' AND id = t.video_id), 'scheduled_at', t.scheduled_at,
    'delete_after', t.delete_after, 'removed_at', t.removed_at, 'updated_at', t.updated_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM media_bunny_removals AS t WHERE t.status IN ('removing', 'failed') OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'backfill', t.id, 'u', json_object(
    'status', t.status, 'stop_reason', substr(t.stop_reason, 1, 200), 'started_at', t.started_at, 'created_at', t.created_at,
    'updated_at', t.updated_at, 'finished_at', t.finished_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM media_backfill_runs AS t WHERE t.status NOT IN ('done', 'cancelled') OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'caption', t.id, 'u', json_object(
    'kind', t.kind, 'video_id', t.video_id, 'channel_id', t.channel_id, 'status', t.status, 'attempts', t.attempts, 'error', substr(t.error, 1, 200),
    'progress_done', t.progress_done, 'progress_total', t.progress_total, 'cost_usd', t.cost_usd, 'created_at', t.created_at,
    'updated_at', t.updated_at, 'finished_at', t.finished_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM caption_jobs AS t WHERE t.status NOT IN ('ready', 'cancelled') OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'short_run', t.id, 'u', json_object(
    'video_id', t.video_id, 'channel_id', t.channel_id, 'status', t.status, 'round', t.round, 'attempt', t.attempt, 'error', substr(t.error, 1, 200),
    'neurons_used', t.neurons_used, 'created_at', t.created_at, 'updated_at', t.updated_at, 'completed_at', t.completed_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM short_suggestion_runs AS t WHERE t.status <> 'ready' OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'short_extract', t.id, 'u', json_object(
    'source_video_id', t.source_video_id, 'target_video_id', t.target_video_id, 'channel_id', t.channel_id, 'status', t.status,
    'progress', t.progress, 'run_id', t.run_id, 'error', substr(t.error, 1, 200), 'created_at', t.created_at, 'updated_at', t.updated_at,
    'finished_at', t.finished_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM short_extractions AS t WHERE t.status NOT IN ('ready', 'cancelled') OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'youtube', t.id, 'u', json_object(
    'channel_id', t.channel_id, 'status', t.status, 'error', substr(t.error, 1, 200), 'created_at', t.created_at, 'updated_at', t.updated_at,
    'finished_at', t.finished_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM yt_imports AS t WHERE t.status NOT IN ('finished', 'cancelled') OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'pull', t.video_id, 'u', json_object(
    'channel_id', t.channel_id, 'status', t.status, 'attempts', t.attempts, 'error_code', t.error_code, 'stored', t.stored, 'bytes', t.bytes,
    'created_at', t.created_at, 'updated_at', t.updated_at
  ), CAST(unixepoch(t.updated_at, 'subsec') * 1000 AS INTEGER)
FROM video_pull_jobs AS t WHERE t.status <> 'done' OR t.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'social_post', t.id, 'u', json_object(
    'channel_id', t.channel_id, 'event', t.event, 'entity_id', t.entity_id, 'status', t.status, 'attempts', t.attempts,
    'last_error', substr(t.last_error, 1, 200), 'cost_micros', t.cost_micros, 'created_at', t.created_at, 'updated_at', t.updated_at,
    'sent_at', t.sent_at
  ), t.updated_at
FROM social_deliveries AS t WHERE t.status NOT IN ('sent', 'cancelled') OR t.updated_at >= (unixepoch('now', '-7 days') * 1000);

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'social_webhook', t.id, 'u', json_object(
    'channel_id', t.channel_id, 'event', t.event, 'entity_id', t.entity_id, 'status', t.status, 'attempts', t.attempts,
    'last_error', substr(t.last_error, 1, 200), 'created_at', t.created_at, 'updated_at', t.updated_at
  ), t.updated_at
FROM social_webhook_deliveries AS t WHERE t.status <> 'sent' OR t.updated_at >= (unixepoch('now', '-7 days') * 1000);

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'account_event', t.jti, 'u', json_object(
    'type', t.type, 'status', t.status, 'error', substr(t.error, 1, 200), 'received_at', t.received_at, 'settled_at', t.settled_at
  ), COALESCE(t.settled_at, t.received_at)
FROM account_events_received AS t WHERE t.status IN ('received', 'failed');

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'index_repair', t.entity || ':' || t.id, 'u', json_object(
    'entity', t.entity, 'object_id', t.id, 'status', t.status, 'attempts', t.attempts, 'reason', t.reason,
    'last_error', substr(t.last_error, 1, 200), 'next_attempt_at', t.next_attempt_at, 'created_at', t.created_at, 'updated_at', t.updated_at
  ), t.updated_at
FROM index_repairs AS t WHERE 1 = 1;

INSERT INTO job_outbox (src, id, op, snap, at)
SELECT 'category', t.subject_id, 'u', json_object(
    'subject_type', t.subject_type, 'channel_id', t.channel_id, 'status', t.status, 'attempts', t.attempts,
    'last_error', substr(t.last_error, 1, 200), 'created_at', t.created_at, 'updated_at', t.updated_at
  ), t.updated_at
FROM category_suggestions AS t WHERE t.status IN ('pending', 'failed', 'budget');
