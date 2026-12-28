-- The collaborations of one video or recording, and of one channel, newest first and in every state: the
-- videos admin's lists (AUN-958). The channel that invites has its own index already (idx_collaborations_owner).
CREATE INDEX IF NOT EXISTS idx_collaborations_item_at ON collaborations (item_kind, item_id, invited_at, id);
CREATE INDEX IF NOT EXISTS idx_collaborations_channel_at_all ON collaborations (channel_id, invited_at, id);
