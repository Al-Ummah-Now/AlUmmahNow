-- New since the last visit (Story 29.15). On the member's own row of each channel: when they last opened
-- its page (null: never since subscribing). It goes with the row, on unsubscribe and on erasure.
ALTER TABLE channel_subscribers ADD COLUMN visited_at INTEGER;
-- When the member last opened the Subscriptions page: the line between new and seen videos there.
CREATE TABLE IF NOT EXISTS subscription_feed_visits (
  user_id TEXT PRIMARY KEY,
  visited_at INTEGER NOT NULL
) WITHOUT ROWID;
