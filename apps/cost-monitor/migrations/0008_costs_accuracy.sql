-- COSTS-ACCURACY (owner 2026-12-06): Workers AI as Cloudflare measures it, what each source could
-- read per day (measured, final or no access, and why), and a credential for the Cloudflare account
-- used before the move (2026-12-05). Expand-compatible: the previous collector and admin-api ignore
-- the new tables, and cost_credentials keeps every column (it is rebuilt only to widen its CHECK).

-- Workers AI Neurons per account, UTC day and model (GraphQL aiInferenceAdaptiveGroups). The
-- dataset is account-wide: Cloudflare does not tag inferences per Worker, and the 10,000 free
-- Neurons a day are the account's.
CREATE TABLE IF NOT EXISTS cf_ai_usage_daily (
  day TEXT NOT NULL,
  account_id TEXT NOT NULL,
  model TEXT NOT NULL,
  neurons REAL NOT NULL DEFAULT 0,
  requests REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, account_id, model)
);

-- Per source, account and UTC day: 'measured' (read, the day may still change), 'final' (read after
-- the day closed) or 'no_access' with the credential, the reason and the missing permission. The
-- Costs page labels every figure from these rows; nothing reads as $0 without one.
CREATE TABLE IF NOT EXISTS cost_source_days (
  source TEXT NOT NULL,           -- cloudflare_ops | containers | workers_ai | bunny | resend | deepl
  account_id TEXT NOT NULL DEFAULT '',
  day TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('measured', 'final', 'no_access')),
  credential TEXT,                -- cloudflare | cloudflare_old | bunny | resend | deepl
  reason TEXT,                    -- ok | no_token | invalid | wrong_account | missing_permission
  permission TEXT,                -- analytics | containers | billing | ... (shared-types CF_PERMISSIONS)
  detail TEXT,                    -- HTTP status and counts only, never a key or a body
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source, account_id, day)
);
CREATE INDEX IF NOT EXISTS idx_cost_source_days_day ON cost_source_days (day);

-- cost_credentials gains 'cloudflare_old' (a read-only token of the account before the move, for
-- the December days that ran there). SQLite cannot alter a CHECK: same columns, rows copied.
CREATE TABLE cost_credentials_new (
  provider TEXT PRIMARY KEY CHECK (provider IN ('cloudflare', 'cloudflare_old', 'bunny', 'resend')),
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  key_id TEXT NOT NULL,
  last4 TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_by_name TEXT,
  updated_at TEXT NOT NULL,
  test_ok INTEGER,
  test_message TEXT,
  test_at TEXT,
  test_detail TEXT
);
INSERT INTO cost_credentials_new (provider, ciphertext, iv, key_id, last4, updated_by, updated_by_name, updated_at, test_ok, test_message, test_at, test_detail)
  SELECT provider, ciphertext, iv, key_id, last4, updated_by, updated_by_name, updated_at, test_ok, test_message, test_at, test_detail FROM cost_credentials;
DROP TABLE cost_credentials;
ALTER TABLE cost_credentials_new RENAME TO cost_credentials;
