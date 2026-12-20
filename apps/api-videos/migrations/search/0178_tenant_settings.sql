-- Brand settings, one row per setting (packages/tenancy/src/settings.ts; wiki AUN-TENANTS §5).
-- Expand-only. Each tenant has its own database, so there is no tenant column. Written by admin-api
-- (/api/brand-settings, audited in site_settings_log). No row = the brand's default from the registry;
-- a reset deletes the row.
CREATE TABLE IF NOT EXISTS tenant_settings (
  path TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;

-- "Use default" on a feature switch. The row stays, because its version guards writes and orders the
-- history. While default_version = version the switch follows the registry default; any later write
-- raises version and so ends it, also one by code that doesn't know this column.
ALTER TABLE feature_switches ADD COLUMN default_version INTEGER;
