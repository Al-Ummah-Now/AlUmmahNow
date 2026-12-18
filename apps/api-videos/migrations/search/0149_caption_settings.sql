-- Captions & translation settings, one row per setting (shared-types caption-settings.ts).
-- Expand-only. Written by api-videos (admin › Content › Captions & translation; admin-api checks
-- creators:manage and audits); read by api-videos and by the processor, which takes the caption and
-- inline budgets from here when it reserves, so a change applies to jobs already queued.
-- `value` is JSON. No row = the code default. The old settings file (global_settings
-- captions/settings.json) is still read for a setting without a row, until an admin saves it here.
CREATE TABLE IF NOT EXISTS caption_settings (
  path TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
