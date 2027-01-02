-- The public copies of uploaded pictures (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md §Uploaded pictures). Each has its
-- row from before its file is stored until after the file is deleted and out of every cache (api-videos lib/media/
-- picture-state.ts), so nothing that stops halfway loses one, and it is always known whether it is the clear picture.
-- Expand-only: one new table, two columns and two indexes. kept_rev and drop_rev of blur_cases are carried over and not read any more; they stay for a
-- rollback of the code.
CREATE TABLE IF NOT EXISTS picture_copies (
  -- `pub/pictures/<rev>/picture.<ext>`
  rev TEXT PRIMARY KEY,
  -- Its picture (picture_blur.clear_rev)
  clear_rev TEXT NOT NULL,
  ext TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('clear', 'blurred')),
  -- new: being stored. used: shown (picture_blur.shown_rev), or a blurred one that is kept while the picture itself is shown.
  -- going: to be deleted
  state TEXT NOT NULL CHECK (state IN ('new', 'used', 'going')),
  tries INTEGER NOT NULL DEFAULT 0,
  -- new: from then on it was given up. going: the next try
  next_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_picture_copies_picture ON picture_copies (clear_rev);
CREATE INDEX IF NOT EXISTS idx_picture_copies_due ON picture_copies (next_at) WHERE state IN ('new', 'going');

-- The tries of removing the file at the public address (public_left), apart from those of the check (attempts, next_at)
ALTER TABLE picture_blur ADD COLUMN public_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE picture_blur ADD COLUMN public_next_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_picture_blur_public_due ON picture_blur (public_next_at) WHERE public_left = 1;
-- Blurred by a person, and its copy is still to make
CREATE INDEX IF NOT EXISTS idx_picture_blur_grey ON picture_blur (next_at) WHERE state = 'women' AND shown_rev IS NULL;

-- A copy that a check named and did not finish can be either kind: it goes, and the next check makes another one
INSERT OR IGNORE INTO picture_copies (rev, clear_rev, ext, kind, state, created_at)
  SELECT shown_rev, clear_rev, shown_ext, CASE state WHEN 'women' THEN 'blurred' ELSE 'clear' END, CASE state WHEN 'waiting' THEN 'going' ELSE 'used' END, updated_at
    FROM picture_blur WHERE shown_rev IS NOT NULL AND shown_ext IS NOT NULL;
UPDATE picture_blur SET shown_rev = NULL, shown_ext = NULL WHERE state = 'waiting' AND shown_rev IS NOT NULL;
INSERT OR IGNORE INTO picture_copies (rev, clear_rev, ext, kind, state, created_at)
  SELECT kept_rev, of_rev, kept_ext, 'blurred', 'used', updated_at FROM blur_cases WHERE kept_rev IS NOT NULL AND kept_ext IS NOT NULL;
INSERT OR IGNORE INTO picture_copies (rev, clear_rev, ext, kind, state, created_at)
  SELECT drop_rev, of_rev, drop_ext, 'clear', 'going', updated_at FROM blur_cases WHERE drop_rev IS NOT NULL AND drop_ext IS NOT NULL;
