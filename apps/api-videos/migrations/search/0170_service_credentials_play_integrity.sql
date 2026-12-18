-- Service keys (0169): + the Google service account key Play Integrity uses, set by a super admin on
-- videos admin → Mobile apps → Android, and a `label` column for the name the page shows in place of
-- last4 (for that key: the service account's email, never anything from the private key).
--
-- SQLite can't change a CHECK in place, so service_credentials is rebuilt with its rows (the DeepL
-- key, if one is set). Old code reads the new table unchanged: it only gains a column and a value.
CREATE TABLE service_credentials_v2 (
  provider TEXT PRIMARY KEY CHECK (provider IN ('deepl', 'play_integrity')),
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  key_id TEXT NOT NULL,
  last4 TEXT NOT NULL,
  plan TEXT,                      -- DeepL: 'free' (key ends in ':fx') | 'pro'; NULL for other keys
  label TEXT,                     -- Play Integrity: the service account email; NULL for DeepL
  updated_by TEXT NOT NULL,
  updated_by_name TEXT,
  updated_at TEXT NOT NULL,
  test_ok INTEGER,
  test_code TEXT,                 -- DeepL: ok | invalid | quota | rate_limited | unavailable | unreachable | unreadable
                                  -- Play Integrity: ok | bad_private_key | refused | rate_limited | unavailable | unreachable | unreadable
  test_detail TEXT,               -- JSON of the last test's numbers (no key, no body)
  test_at TEXT
);
INSERT INTO service_credentials_v2 (provider, ciphertext, iv, key_id, last4, plan, label, updated_by, updated_by_name, updated_at, test_ok, test_code, test_detail, test_at)
  SELECT provider, ciphertext, iv, key_id, last4, plan, NULL, updated_by, updated_by_name, updated_at, test_ok, test_code, test_detail, test_at FROM service_credentials;
DROP TABLE service_credentials;
ALTER TABLE service_credentials_v2 RENAME TO service_credentials;
