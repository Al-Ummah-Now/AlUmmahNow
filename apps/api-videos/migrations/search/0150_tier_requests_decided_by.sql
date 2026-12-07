-- Account erasure (processor erasure/user-traces.ts) scrubs the staff member who decided tier
-- requests: UPDATE tier_requests ... WHERE decided_by = ?. No index covered decided_by, so every
-- erasure read the whole table (QA D1 cost audit, 2026-12, #2289). Expand-only.
CREATE INDEX IF NOT EXISTS idx_tier_requests_decided_by ON tier_requests (decided_by) WHERE decided_by IS NOT NULL;
