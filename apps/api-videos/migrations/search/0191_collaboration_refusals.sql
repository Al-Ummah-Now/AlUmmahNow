-- The channels a channel takes no invitations from (AUN-958), however many: one page of the list, newest
-- first, and the rows that name a channel deleted for good.
CREATE INDEX IF NOT EXISTS idx_collaboration_refusals_list ON collaboration_refusals (channel_id, created_at, refused_channel_id);
CREATE INDEX IF NOT EXISTS idx_collaboration_refusals_refused ON collaboration_refusals (refused_channel_id);
