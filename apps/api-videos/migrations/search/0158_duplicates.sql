CREATE TABLE IF NOT EXISTS duplicate_evidence (
  video_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  input_revision TEXT NOT NULL,
  evidence_revision TEXT NOT NULL,
  content_hash TEXT,
  import_source TEXT,
  fingerprint TEXT,
  duration_bucket INTEGER,
  evidence_json TEXT NOT NULL,
  indexed_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_duplicate_evidence_channel ON duplicate_evidence(channel_id, video_id);
CREATE INDEX IF NOT EXISTS idx_duplicate_evidence_hash ON duplicate_evidence(content_hash, video_id) WHERE content_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_duplicate_evidence_import ON duplicate_evidence(import_source, video_id) WHERE import_source IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_duplicate_evidence_fingerprint ON duplicate_evidence(fingerprint, video_id) WHERE fingerprint IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_duplicate_evidence_duration ON duplicate_evidence(channel_id, duration_bucket, video_id) WHERE duration_bucket IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_duplicate_evidence_global_duration ON duplicate_evidence(duration_bucket, video_id) WHERE duration_bucket IS NOT NULL;

CREATE TABLE IF NOT EXISTS duplicate_pairs (
  left_id TEXT NOT NULL,
  right_id TEXT NOT NULL,
  left_channel_id TEXT NOT NULL,
  right_channel_id TEXT NOT NULL,
  confidence TEXT NOT NULL CHECK (confidence IN ('exact', 'likely', 'possible')),
  signals_json TEXT NOT NULL,
  left_evidence_revision TEXT NOT NULL,
  right_evidence_revision TEXT NOT NULL,
  revision TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (left_id, right_id),
  CHECK (left_id < right_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_duplicate_pairs_right ON duplicate_pairs(right_id, left_id);
CREATE INDEX IF NOT EXISTS idx_duplicate_pairs_left_channel ON duplicate_pairs(left_channel_id, confidence, left_id, right_id);
CREATE INDEX IF NOT EXISTS idx_duplicate_pairs_right_channel ON duplicate_pairs(right_channel_id, confidence, left_id, right_id);
CREATE INDEX IF NOT EXISTS idx_duplicate_pairs_confidence ON duplicate_pairs(confidence, left_id, right_id);
CREATE INDEX IF NOT EXISTS idx_duplicate_pairs_scope ON duplicate_pairs((left_channel_id <> right_channel_id), confidence, left_id, right_id);

CREATE TABLE IF NOT EXISTS duplicate_pair_decisions (
  left_id TEXT NOT NULL,
  right_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  dismissed_at TEXT,
  keeper_id TEXT,
  keeper_revision TEXT,
  PRIMARY KEY (left_id, right_id, scope_key)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_duplicate_pair_decisions_right ON duplicate_pair_decisions(right_id, left_id);

CREATE TABLE IF NOT EXISTS duplicate_requests (
  actor_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_key TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  response_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (actor_id, operation, request_key)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_duplicate_requests_expiry ON duplicate_requests(expires_at);

CREATE TABLE IF NOT EXISTS duplicate_removals (
  video_id TEXT PRIMARY KEY,
  keeper_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'removed', 'restoring', 'restored', 'purged')),
  journal_json TEXT NOT NULL,
  removed_at TEXT,
  restorable_until TEXT,
  public_redirect INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_duplicate_removals_channel ON duplicate_removals(channel_id, state, removed_at DESC, video_id);
CREATE INDEX IF NOT EXISTS idx_duplicate_removals_state ON duplicate_removals(state, removed_at DESC, video_id);
CREATE INDEX IF NOT EXISTS idx_duplicate_removals_keeper ON duplicate_removals(keeper_id, state, video_id);
CREATE INDEX IF NOT EXISTS idx_duplicate_removals_job ON duplicate_removals(job_id, video_id);

CREATE TABLE IF NOT EXISTS duplicate_bulk_previews (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  selection_json TEXT NOT NULL,
  expires_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_duplicate_bulk_previews_expiry ON duplicate_bulk_previews(expires_at);

CREATE INDEX IF NOT EXISTS idx_content_ownership_video_duplicate_scan ON content_ownership(channel_id, id) WHERE kind = 'video';

CREATE TABLE IF NOT EXISTS duplicate_groups (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  channel_id TEXT,
  group_key TEXT NOT NULL,
  confidence TEXT NOT NULL CHECK (confidence IN ('exact', 'likely', 'possible')),
  signal TEXT,
  pinned_keeper_id TEXT,
  pinned_revision TEXT,
  member_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (scope_key, group_key)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_duplicate_groups_scope ON duplicate_groups(scope_key, confidence, id) WHERE member_count >= 2;
CREATE INDEX IF NOT EXISTS idx_duplicate_groups_channels ON duplicate_groups(channel_id, scope_key, confidence, id) WHERE member_count >= 2;
CREATE INDEX IF NOT EXISTS idx_duplicate_groups_visible ON duplicate_groups(confidence, id) WHERE member_count >= 2;

CREATE TABLE IF NOT EXISTS duplicate_group_members (
  group_id TEXT NOT NULL REFERENCES duplicate_groups(id) ON DELETE CASCADE,
  video_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  evidence_revision TEXT NOT NULL,
  PRIMARY KEY (group_id, video_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_duplicate_group_members_video ON duplicate_group_members(video_id, group_id);
CREATE INDEX IF NOT EXISTS idx_duplicate_group_members_channel ON duplicate_group_members(group_id, channel_id, video_id);

CREATE TRIGGER IF NOT EXISTS duplicate_members_added AFTER INSERT ON duplicate_group_members
BEGIN
  UPDATE duplicate_groups SET member_count = member_count + 1 WHERE id = new.group_id;
END;

CREATE TRIGGER IF NOT EXISTS duplicate_members_deleted AFTER DELETE ON duplicate_group_members
BEGIN
  UPDATE duplicate_groups SET member_count = member_count - 1 WHERE id = old.group_id;
END;

CREATE TABLE IF NOT EXISTS duplicate_scan_state (
  channel_id TEXT PRIMARY KEY,
  last_scanned_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_duplicate_jobs_actor ON admin_jobs(actor_id, created_at DESC, id)
WHERE kind IN ('duplicates.scan', 'duplicates.remove', 'duplicates.bulk-remove', 'duplicates.playlist-remove', 'duplicates.restore');

CREATE TABLE IF NOT EXISTS duplicate_video_leases (
  video_id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS duplicate_playlist_journal (
  video_id TEXT NOT NULL,
  playlist_id TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  PRIMARY KEY (video_id, playlist_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS duplicate_metadata_journal (
  video_id TEXT NOT NULL,
  item TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (video_id, item)
) WITHOUT ROWID;
