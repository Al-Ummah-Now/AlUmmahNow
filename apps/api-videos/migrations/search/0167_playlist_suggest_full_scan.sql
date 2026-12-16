-- Suggested playlists (wiki AUN-PLAYLIST-SUGGEST D16): which keys version a channel's last full scan
-- (backfill of every stored video) wrote. 0: none yet. Regroups after uploads index only the videos they
-- wrote, so a channel with 0 (or an older version) gets a full scan at its next Studio visit.
ALTER TABLE playlist_suggest_state ADD COLUMN full_scan_version INTEGER NOT NULL DEFAULT 0;
