-- Corrections of the check for women (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md §Corrections): what people say is
-- wrong about a picture or a video, what a person on the team decided, and who looked. A row goes with its picture or video
-- (api-videos lib/media/picture-blur.ts erasePicture, lib/videoSideRecords.ts), a request with the account that sent it.
-- Expand-only: three new tables.
CREATE TABLE IF NOT EXISTS blur_cases (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('picture', 'video')),
  -- A picture: its path, as in picture_blur. A video: its id
  subject TEXT NOT NULL,
  -- The file all of this is about (picture_blur.clear_rev, or the video's clear version). Another file starts again
  of_rev TEXT NOT NULL,
  -- idle: nobody asks for anything
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'open', 'decided')),
  waiting_since INTEGER,
  decision TEXT CHECK (decision IN ('keep', 'show', 'blur', 'people')),
  decided_by TEXT,
  decided_at INTEGER,
  -- How often somebody decided about this file: after the first time a request blurs nothing by itself
  decisions INTEGER NOT NULL DEFAULT 0,
  -- 1: a request blurred the whole video until somebody decides; `reported_json` is what it was before
  veiled INTEGER NOT NULL DEFAULT 0 CHECK (veiled IN (0, 1)),
  reported_json TEXT,
  -- What it was before the decision, for the undo
  undo_json TEXT,
  -- What the file is to become, and how far that is. waits: a new version of the video has to be made first. moot: the file is another one
  target_json TEXT,
  apply TEXT NOT NULL DEFAULT 'none' CHECK (apply IN ('none', 'due', 'done', 'waits', 'moot')),
  tries INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  -- A picture's blurred copy, kept while the picture itself is shown
  kept_rev TEXT,
  kept_ext TEXT,
  -- A public copy of a clear picture that is being made, or has to go
  drop_rev TEXT,
  drop_ext TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (kind, subject)
);
CREATE INDEX IF NOT EXISTS idx_blur_cases_open ON blur_cases (waiting_since, id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_blur_cases_decided ON blur_cases (decided_at, id) WHERE status = 'decided';
CREATE INDEX IF NOT EXISTS idx_blur_cases_due ON blur_cases (next_at) WHERE apply = 'due';
CREATE INDEX IF NOT EXISTS idx_blur_cases_decided_by ON blur_cases (decided_by) WHERE decided_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS blur_requests (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  of_rev TEXT NOT NULL,
  user_id TEXT NOT NULL,
  -- show: there is no woman in it. blur: a woman is not blurred
  want TEXT NOT NULL CHECK (want IN ('show', 'blur')),
  owner INTEGER NOT NULL DEFAULT 0 CHECK (owner IN (0, 1)),
  created_at INTEGER NOT NULL,
  -- Once per person and file, also after a decision
  UNIQUE (case_id, of_rev, user_id, want)
);
CREATE INDEX IF NOT EXISTS idx_blur_requests_user ON blur_requests (user_id, created_at);

-- Who looked at a clear picture, who decided, who took it back
CREATE TABLE IF NOT EXISTS blur_case_log (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('looked', 'keep', 'show', 'blur', 'people', 'undone')),
  actor_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_blur_case_log_case ON blur_case_log (case_id, at);
CREATE INDEX IF NOT EXISTS idx_blur_case_log_actor ON blur_case_log (actor_id);
