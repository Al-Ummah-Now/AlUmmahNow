-- Caption versions (AUN-CAPTIONS; packages/shared-types/src/caption-versions.ts, lib/captions/versions.ts).
-- One row per transcription, translation, upload or import; its text is in the subtitles bucket
-- (<videoId>/versions/<language>/<id>.json). Nothing is filled in here: a video's drafts and tracks
-- become rows the first time its captions are worked on (lib/captions/versionAdopt.ts), and until
-- then viewers read the same files as before.

CREATE TABLE IF NOT EXISTS caption_versions (
  -- cv_ + ULID; one made from an older draft or track has an id made from it, so making it twice is one row
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  language TEXT NOT NULL COLLATE NOCASE,
  -- "Version 3"
  number INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('transcribe', 'translate', 'upload', 'device', 'import', 'review')),
  state TEXT NOT NULL CHECK (state IN ('in_progress', 'ready', 'failed')),
  error TEXT,
  -- The track's name, when the channel or an older track gave one
  label TEXT,
  -- Translations: what it was made from (language and number stay after that version is deleted)
  source_version_id TEXT,
  source_language TEXT,
  source_number INTEGER,
  -- The run that writes it (caption_jobs.id); absent for uploads, on-device and review transcripts
  job_id TEXT,
  -- The press that started it, for what has no job
  request_key TEXT,
  provider TEXT,
  model TEXT,
  -- NULL: automatic, or the person is gone
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  -- The file's edit counter and counts, copied here for the list
  edit_version INTEGER NOT NULL DEFAULT 0,
  edited INTEGER NOT NULL DEFAULT 0,
  cues INTEGER NOT NULL DEFAULT 0,
  pending_quran INTEGER NOT NULL DEFAULT 0,
  lines_needing_review INTEGER NOT NULL DEFAULT 0,
  -- An uploaded file: its format, and the edit (the first) at which it is served exactly as it is
  file_format TEXT,
  raw_version INTEGER,
  content_hash TEXT,
  -- Made from an older draft or track: which one
  legacy_ref TEXT,
  adopted_by TEXT,
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
  published_at TEXT,
  published_by TEXT,
  published_version INTEGER
) WITHOUT ROWID;

-- Viewers get one version per language, whoever presses Publish at the same moment
CREATE UNIQUE INDEX IF NOT EXISTS idx_caption_versions_published ON caption_versions (video_id, language) WHERE published = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_caption_versions_number ON caption_versions (video_id, language, number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_caption_versions_job ON caption_versions (job_id) WHERE job_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_caption_versions_request ON caption_versions (request_key) WHERE request_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_caption_versions_legacy ON caption_versions (video_id, language, legacy_ref) WHERE legacy_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_caption_versions_created_by ON caption_versions (created_by) WHERE created_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_caption_versions_updated_by ON caption_versions (updated_by) WHERE updated_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_caption_versions_published_by ON caption_versions (published_by) WHERE published_by IS NOT NULL;

-- Per video and language: the last number given out (never again, also after a delete), and how many
-- times what viewers see was changed, which orders the writes of the published file. synced_seq: the
-- last change whose files and video record are all written; while it is behind, somebody finishes it
-- (lib/captions/finish-changes.ts).
CREATE TABLE IF NOT EXISTS caption_version_counters (
  video_id TEXT NOT NULL,
  language TEXT NOT NULL COLLATE NOCASE,
  last_number INTEGER NOT NULL DEFAULT 0,
  publish_seq INTEGER NOT NULL DEFAULT 0,
  synced_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (video_id, language)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_caption_version_counters_unsynced ON caption_version_counters (video_id, language) WHERE publish_seq > synced_seq;

-- Deleted versions whose text is not removed yet: written in the step that deletes the row, gone when
-- the files are. No person's id here.
CREATE TABLE IF NOT EXISTS caption_version_deletions (
  version_id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  language TEXT NOT NULL COLLATE NOCASE,
  -- Made from an older draft, which goes with the last such version
  legacy INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_caption_version_deletions_video ON caption_version_deletions (video_id);

-- Caption files at the places only the release before versions uses, whose text is kept in a version.
-- `mark`: which write of the file that is. It is removed from `due_at` on, if it is still that write;
-- `seen_at`: the last cron tick of this release, so a release that ran in between is noticed
-- (lib/captions/oldFiles.ts). No person's id here.
CREATE TABLE IF NOT EXISTS caption_old_files (
  object_key TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  language TEXT NOT NULL COLLATE NOCASE,
  mark TEXT NOT NULL,
  due_at TEXT NOT NULL,
  seen_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_caption_old_files_video ON caption_old_files (video_id);

-- The version a job writes, the version a translation reads, and the press that started the job
ALTER TABLE caption_jobs ADD COLUMN version_id TEXT;
ALTER TABLE caption_jobs ADD COLUMN source_version_id TEXT;
ALTER TABLE caption_jobs ADD COLUMN request_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_caption_jobs_request ON caption_jobs (request_key) WHERE request_key IS NOT NULL;
