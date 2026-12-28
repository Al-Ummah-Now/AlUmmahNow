-- Erasing an account takes its id out of the collaboration notices other people hold (AUN-958). New ones
-- never store who acted, so this index stays small.
CREATE INDEX IF NOT EXISTS idx_notifications_collaboration_actor ON notifications (actor_id) WHERE category = 'collaborations' AND actor_id IS NOT NULL;
