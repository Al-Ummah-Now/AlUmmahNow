-- Shorts from videos and suggested Shorts (wiki AUN-SHORTS-EXTRACT §5.1 and §9, AUN-SHORTS-SUGGEST §10).
-- Ships dark: every tier gets 0 (the features stay hidden) until an admin gives it an allowance on the
-- Tiers page, and the shortsExtract / shortsSuggest / shortsSuggestAuto switches start off. An
-- unlimited tier ignores the counts in code (tierAllowsShorts*), like every other tier limit.
-- Expand-only.
ALTER TABLE creator_tiers ADD COLUMN shorts_extract_per_month INTEGER NOT NULL DEFAULT 0;
ALTER TABLE creator_tiers ADD COLUMN shorts_suggest_hours_per_month INTEGER NOT NULL DEFAULT 0;
ALTER TABLE creator_tiers ADD COLUMN shorts_suggest_auto_hours_per_month INTEGER NOT NULL DEFAULT 0;

-- One row per Short a creator asked to cut from one of their videos. The row id is also the new
-- Short's video id (target_video_id is set once the Short's record exists). Rows stay while the
-- Short exists (its provenance); failed and cancelled rows are removed by the daily cleanup.
CREATE TABLE IF NOT EXISTS short_extractions (
  id TEXT PRIMARY KEY,                    -- uuid
  channel_id TEXT NOT NULL,
  source_video_id TEXT NOT NULL,
  target_video_id TEXT,                   -- the new Short, once created
  created_by TEXT NOT NULL,               -- the acting user
  owner_id TEXT NOT NULL,                 -- the channel owner at request time (tier, allowance)
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  framing TEXT NOT NULL,                  -- JSON shortFramingSchema
  output_width INTEGER,
  output_height INTEGER,
  options TEXT NOT NULL,                  -- JSON { title, description, visibility, includeSourceLink, copyCaptions }
  suggestion_id TEXT,                     -- AUN-SHORTS-SUGGEST hand-off
  status TEXT NOT NULL DEFAULT 'queued',  -- queued | rendering | processing | ready | failed | cancelled
  progress INTEGER NOT NULL DEFAULT 0,    -- 0..100 of the render
  error TEXT,                             -- a reason code only
  run_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  counted_month TEXT,                     -- 'YYYY-MM' (UTC) once ready: the allowance it counts in
  origin TEXT,                            -- the request's "via" fields (auditViaOf JSON), like channel_audit.origin
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_short_extractions_channel ON short_extractions (channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_short_extractions_source ON short_extractions (source_video_id, created_at);
CREATE INDEX IF NOT EXISTS idx_short_extractions_target ON short_extractions (target_video_id);
CREATE INDEX IF NOT EXISTS idx_short_extractions_owner_month ON short_extractions (owner_id, counted_month);
