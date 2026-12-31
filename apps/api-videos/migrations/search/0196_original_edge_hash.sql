-- The SHA-256 of the first and last MiB of a kept original (Admin Tools import, lib/admin/channelVideos.ts): made once by the
-- admin job 'import.edge-hashes' when a file of the same size may be this video, and kept when the original is removed.
-- Null: not made. Expand-only: one nullable column.
ALTER TABLE media_originals ADD COLUMN edge_hash TEXT;
