-- Deleting a webhook is a soft delete (#1487): it stops getting updates at once, stays restorable
-- from the videos admin's Status page for 30 days, then the status Worker's daily prune deletes it
-- and its deliveries. Email subscribers are never soft deleted: unsubscribing and a removal request
-- delete the row at once (the erasure rule), so these columns stay NULL for them.
ALTER TABLE subscribers ADD COLUMN deleted_at TEXT;
ALTER TABLE subscribers ADD COLUMN deleted_by TEXT;
-- The admin list (active / recently deleted webhooks) and the daily purge
CREATE INDEX subscribers_kind_deleted ON subscribers (kind, deleted_at);
