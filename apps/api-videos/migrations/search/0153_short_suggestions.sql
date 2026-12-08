-- Suggested Shorts (wiki AUN-SHORTS-SUGGEST §11): one run per "Suggest Shorts" (or automatic) analysis of
-- a video, and the clips it found. Ships dark: the shortsSuggest switch is off by default and every tier
-- starts with 0 hours (migration 0152). Expand-only.

-- A run: waiting_captions → waiting_audio → analyzing → ready, or failed. counted_minutes is the
-- video's started minutes, held against the channel owner's monthly hours (counted_month, 'YYYY-MM'
-- UTC) from the moment the run starts and given back (0) when it fails. A cached answer for the same
-- revision and transcript (source_rev, caption_hash) makes no run and costs nothing.
CREATE TABLE IF NOT EXISTS short_suggestion_runs (
  id TEXT PRIMARY KEY,                    -- uuid; also the audio_profile job id
  channel_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,                 -- the channel owner at request time (tier, allowance)
  video_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,             -- the acting user, or a system requester for automatic runs
  source_rev TEXT,                        -- the media revision the audio profile is keyed on (null: no R2 rendition)
  caption_hash TEXT,                      -- sha-256 of the transcript's identity (source, language, version)
  transcript_source TEXT CHECK (transcript_source IS NULL OR transcript_source IN ('draft', 'published', 'review')),
  transcript_language TEXT,
  transcript_key TEXT,
  caption_job_id TEXT,                    -- the caption job a waiting_captions run waits on
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'auto')),
  status TEXT NOT NULL CHECK (status IN ('waiting_captions', 'waiting_audio', 'analyzing', 'ready', 'failed')),
  audio_profile_key TEXT,                 -- shorts-audio/<videoId>/<rev>/profile.v1.json, when there is one
  duration_sec REAL NOT NULL DEFAULT 0,
  model TEXT,
  neurons_used REAL NOT NULL DEFAULT 0,
  counted_minutes INTEGER NOT NULL DEFAULT 0,
  counted_month TEXT,
  error TEXT,                             -- a reason code only
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
-- One active run per video: a second press joins it
CREATE UNIQUE INDEX IF NOT EXISTS idx_short_suggestion_runs_active ON short_suggestion_runs (video_id) WHERE status IN ('waiting_captions', 'waiting_audio', 'analyzing');
CREATE INDEX IF NOT EXISTS idx_short_suggestion_runs_video ON short_suggestion_runs (video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_short_suggestion_runs_owner_month ON short_suggestion_runs (owner_id, counted_month);
CREATE INDEX IF NOT EXISTS idx_short_suggestion_runs_inputs ON short_suggestion_runs (video_id, source_rev, caption_hash);
CREATE INDEX IF NOT EXISTS idx_short_suggestion_runs_caption_job ON short_suggestion_runs (caption_job_id) WHERE caption_job_id IS NOT NULL;

-- A suggested clip. A newer run of the same video removes the older run's 'new' ones; 'extracted' and
-- 'dismissed' stay (the creator acted on them).
CREATE TABLE IF NOT EXISTS short_suggestions (
  id TEXT PRIMARY KEY,                    -- uuid
  run_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  start_sec REAL NOT NULL,
  end_sec REAL NOT NULL,
  duration_sec REAL NOT NULL,
  title_en TEXT NOT NULL,
  title_ar TEXT NOT NULL,
  hook_quote TEXT NOT NULL,
  reason TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  audio_signals_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'extracted', 'dismissed')),
  extracted_video_id TEXT,                -- the Short made from it (AUN-SHORTS-EXTRACT)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- The channel-wide list (Studio → Short suggestions): by score or by newest, filtered by status
CREATE INDEX IF NOT EXISTS idx_short_suggestions_channel_score ON short_suggestions (channel_id, status, score DESC, id);
CREATE INDEX IF NOT EXISTS idx_short_suggestions_channel_recent ON short_suggestions (channel_id, status, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_short_suggestions_video ON short_suggestions (video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_short_suggestions_run ON short_suggestions (run_id, score DESC);
