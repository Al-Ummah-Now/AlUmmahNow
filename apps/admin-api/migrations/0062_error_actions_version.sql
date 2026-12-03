-- Needs-action items: the version of the last update applied (NeedsActionInput.version). Reports
-- and resolves reach the store through a retrying queue, so they can arrive out of order; one that
-- carries a version older than this is ignored (lib/errors-store.ts). NULL: unversioned, always
-- applied. Read and written on the item's own row (UNIQUE (environment, item_key)).
ALTER TABLE error_actions ADD COLUMN version TEXT;

-- The newest resolve version seen per item, kept even when the resolve found no open item (the item
-- was missing, or already resolved): a report older than it that arrives later is ignored, so a
-- delayed report can't reopen an item that a newer resolve closed. Written by resolveActionItems and
-- checked inside the report upsert's own statement (lib/errors-store.ts). Rows older than the error
-- retention are pruned by updated_at (pruneErrorData), long after any queue retry.
CREATE TABLE error_action_versions (
  environment TEXT NOT NULL,
  item_key TEXT NOT NULL,
  version TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (environment, item_key)
) WITHOUT ROWID;
CREATE INDEX idx_error_action_versions_updated ON error_action_versions (updated_at);
