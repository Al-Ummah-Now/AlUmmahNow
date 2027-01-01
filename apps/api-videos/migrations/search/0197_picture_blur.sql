-- Uploaded pictures while women are blurred (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md §Uploaded pictures): the
-- check of each picture, and where its clear file and the copy everyone is shown are. No rows while the switch has never
-- been on. Goes with the file (api-videos lib/media/picture-blur.ts erasePicture). Expand-only: one new table.
CREATE TABLE IF NOT EXISTS picture_blur (
  -- As in image_owners: the path on the image host, or `/pub/thumbs/<videoId>/<file>` on the media host
  path TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'none', 'women', 'failed')),
  -- public: at its own address still. private: only `priv/pictures/<clear_rev>/clear.<ext>` in the private bucket
  clear TEXT NOT NULL CHECK (clear IN ('public', 'private')),
  clear_rev TEXT NOT NULL UNIQUE,
  ext TEXT NOT NULL,
  -- What everyone is shown: `pub/pictures/<shown_rev>/picture.<shown_ext>`
  shown_rev TEXT UNIQUE,
  shown_ext TEXT,
  -- 1: the clear file is kept privately, and the one at its own address is still to remove (also while the switch is off)
  public_left INTEGER NOT NULL DEFAULT 0 CHECK (public_left IN (0, 1)),
  model TEXT,
  reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_picture_blur_waiting ON picture_blur (next_at) WHERE state = 'waiting';
CREATE INDEX IF NOT EXISTS idx_picture_blur_private ON picture_blur (path) WHERE clear = 'private';
CREATE INDEX IF NOT EXISTS idx_picture_blur_public_left ON picture_blur (next_at) WHERE public_left = 1;
