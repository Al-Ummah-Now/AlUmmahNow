-- Channels and people a viewer blocked for themselves (wiki AUN-VIEWER-BLOCKS). Their videos, Shorts,
-- posts, comments and live chat messages are hidden from that viewer only; nobody is told. Follows the
-- account across devices; erased with the account (and as a target when the blocked account is erased).
CREATE TABLE IF NOT EXISTS viewer_blocks (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('channel', 'user')),
  target_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, target_id)
) WITHOUT ROWID;

-- The settings list, newest first
CREATE INDEX IF NOT EXISTS idx_viewer_blocks_user_created ON viewer_blocks (user_id, created_at);
-- Erasing a blocked person's account removes the rows that name them
CREATE INDEX IF NOT EXISTS idx_viewer_blocks_target ON viewer_blocks (kind, target_id);
