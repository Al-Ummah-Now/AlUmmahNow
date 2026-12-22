-- Which of a member's channels are live now (Story 29.15): one lookup per channel, however many videos it has.
CREATE INDEX IF NOT EXISTS idx_search_videos_live ON search_videos (channel_id) WHERE is_live = 1;
