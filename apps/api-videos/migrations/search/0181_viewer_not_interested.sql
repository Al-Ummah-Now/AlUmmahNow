-- Videos a viewer marked "Not interested" (Epic 29.11, #372). They are left out of what the site suggests to
-- that viewer only (Home, All videos, Recommended, up next); search, channels and playlists still show them.
-- Follows the account across devices; exported and erased with the account.
CREATE TABLE IF NOT EXISTS viewer_not_interested (
  user_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, video_id)
) WITHOUT ROWID;

-- Newest first: the settings list, the lists' filter and dropping the oldest past the most kept
CREATE INDEX IF NOT EXISTS idx_viewer_not_interested_user_created ON viewer_not_interested (user_id, created_at);
