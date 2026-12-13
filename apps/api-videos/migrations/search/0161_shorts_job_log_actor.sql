-- Account erasure replaces an erased admin's id in the Shorts jobs log (processor erasure/user-traces.ts)
-- without reading the whole table. Lines without an actor (most of them) are not indexed.
CREATE INDEX IF NOT EXISTS idx_shorts_job_log_actor ON shorts_job_log (actor_id) WHERE actor_id IS NOT NULL;
