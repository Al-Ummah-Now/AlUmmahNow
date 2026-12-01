-- AUN cost-containers: every line of the Cloudflare bill on Costs.
-- Expand-only: new nullable columns and new tables; the previous collector and admin-api ignore them.

-- Durable Objects meters the bill has and ops_* did not: SQLite rows read and written, key-value
-- delete requests, and SQL stored data (stored_bytes stays the key-value backend's). Images binding
-- transformations (billable events) of our Workers.
ALTER TABLE ops_hourly ADD COLUMN rows_read REAL;
ALTER TABLE ops_hourly ADD COLUMN rows_written REAL;
ALTER TABLE ops_hourly ADD COLUMN deletes REAL;
ALTER TABLE ops_hourly ADD COLUMN sql_stored_bytes REAL;
ALTER TABLE ops_hourly ADD COLUMN image_transforms REAL;
ALTER TABLE ops_daily ADD COLUMN rows_read REAL;
ALTER TABLE ops_daily ADD COLUMN rows_written REAL;
ALTER TABLE ops_daily ADD COLUMN deletes REAL;
ALTER TABLE ops_daily ADD COLUMN sql_stored_bytes REAL;
ALTER TABLE ops_daily ADD COLUMN image_transforms REAL;

-- Containers per application and UTC day (containersUsageAdaptiveGroups, our applications only):
-- CPU as used, memory and disk while running (GiB-/GB-seconds), and egress per price group (GB).
-- cost_usd is list price; admin-api applies the account's included usage to the month.
CREATE TABLE IF NOT EXISTS container_usage_daily (
  day TEXT NOT NULL,
  app TEXT NOT NULL,
  env TEXT NOT NULL CHECK (env IN ('production', 'stage', 'qa')),
  vcpu_s REAL NOT NULL DEFAULT 0,
  memory_gib_s REAL NOT NULL DEFAULT 0,
  disk_gb_s REAL NOT NULL DEFAULT 0,
  egress_na_eu_gb REAL NOT NULL DEFAULT 0,
  egress_oc_kr_tw_gb REAL NOT NULL DEFAULT 0,
  egress_other_gb REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, app)
);
CREATE INDEX IF NOT EXISTS idx_container_usage_daily_env_day ON container_usage_daily (env, day);

-- The whole account's billable usage per UTC day and billable metric (GET
-- /accounts/{id}/billable/usage, needs Billing Read): what Cloudflare bills, every project on the
-- shared account included. meter is the model's key (cost-billing.ts) or NULL for a line it does
-- not know; quantity is in the meter's unit when meter is set, else as Cloudflare states it.
CREATE TABLE IF NOT EXISTS cf_account_usage_daily (
  day TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  metric_name TEXT NOT NULL,
  meter TEXT,
  quantity REAL NOT NULL,
  unit TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, metric_id)
);
CREATE INDEX IF NOT EXISTS idx_cf_account_usage_daily_meter_day ON cf_account_usage_daily (meter, day);
