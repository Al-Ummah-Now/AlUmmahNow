-- Agent access (wiki AUN-AGENTS §6.4): AI assistants and the `aun` CLI acting for a person.
-- Expand-only: new nullable/defaulted columns and new tables.

-- Per tier: may its holders use agents, and how much (admin-managed in Tiers).
-- agent_access 0 = no (the shipped default everywhere; the feature switch is off too).
-- NULL limits = the platform defaults in shared-types AGENT_DEFAULT_LIMITS.
ALTER TABLE creator_tiers ADD COLUMN agent_access INTEGER NOT NULL DEFAULT 0;
ALTER TABLE creator_tiers ADD COLUMN agent_requests_per_minute INTEGER;
ALTER TABLE creator_tiers ADD COLUMN agent_writes_per_day INTEGER;

-- Per user: an admin's allow or deny that beats the tier (a super admin is allowed unless denied).
-- Its own table, so a tier change or a super admin's automatic row never wipes it.
CREATE TABLE IF NOT EXISTS creator_agent_overrides (
    user_id TEXT PRIMARY KEY,
    override TEXT NOT NULL CHECK (override IN ('allow', 'deny')),
    reason TEXT,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL
) WITHOUT ROWID;

-- Agent request counters per user: one row per user and window ('m:<minute>' requests,
-- 'd:<day>' writes, 'c:<day>:<client_id>' requests per app for Operations -> Agents).
-- expires_at lets the cleanup delete old windows through its index; the bucket index serves
-- the per-app range reads.
CREATE TABLE IF NOT EXISTS agent_usage (
    user_id TEXT NOT NULL,
    bucket TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, bucket)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_agent_usage_expires ON agent_usage (expires_at);
CREATE INDEX IF NOT EXISTS idx_agent_usage_bucket ON agent_usage (bucket);
