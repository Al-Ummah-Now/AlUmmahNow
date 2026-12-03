-- Needs-action items: the version of the last update applied (NeedsActionInput.version). Reports
-- and resolves reach the store through a retrying queue, so they can arrive out of order; one that
-- carries a version older than this is ignored (lib/errors-store.ts). NULL: unversioned, always
-- applied. Read and written on the item's own row (UNIQUE (environment, item_key)).
ALTER TABLE error_actions ADD COLUMN version TEXT;
