-- A public comment whose new text waits for the channel's approval: Studio's Held tab lists it beside held
-- comments, by the text that waits. 0 = none, 1 = waits, 2 = waits and carries a link (the Held tab's filter).
-- Written with the row (lib/channelComments/index.ts); no comment has one before this.
ALTER TABLE channel_comments ADD COLUMN edit_waiting INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_channel_comments_edit_waiting ON channel_comments (channel_id, created_at DESC) WHERE edit_waiting > 0;
