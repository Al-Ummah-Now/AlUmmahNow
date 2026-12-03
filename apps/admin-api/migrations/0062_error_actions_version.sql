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

-- Receipts already counted per item (NeedsActionInput.receipts): each adds its count to the item's
-- occurrences once, however often it is reported (a report sent again after its answer was lost, or a
-- later report that repeats unsent receipts). Checked and written in the same batch as the item
-- (lib/errors-store.ts), on the primary key. Pruned by created_at after 35 days, past the 30 days the
-- lake keeps an unsent receipt (rejects/ lifecycle rule).
CREATE TABLE error_action_receipts (
  environment TEXT NOT NULL,
  item_key TEXT NOT NULL,
  receipt TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (environment, item_key, receipt)
) WITHOUT ROWID;
CREATE INDEX idx_error_action_receipts_created ON error_action_receipts (created_at);
