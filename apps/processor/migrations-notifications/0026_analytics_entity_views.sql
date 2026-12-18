-- Covering partial index for lifetime view totals of one entity (channel or video) without
-- scanning dimension breakdown rows (issue #788).
CREATE INDEX IF NOT EXISTS idx_analytics_daily_entity_views
  ON analytics_daily (entity_type, entity_id, day, value)
  WHERE dim = '' AND metric = 'views';
