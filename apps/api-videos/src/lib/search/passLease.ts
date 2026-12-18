/**
 * A short lease in search_meta, so only one worker walks a pass at a time (#2458 review B2). The unique
 * index on active rebuild jobs (search migration 0156) keeps a second job from being queued. The lease also
 * covers a redelivered step that overlaps the one still running, and the inline sweep. Without it, one
 * pass's reset wiped the other's cursor, and a finishing pass could prune rows the other had just written.
 *
 * Same shape as the ownership heal lease: take it only when it is free or stale, and release only the
 * lease this holder took. A holder that overran its lease never deletes the next holder's.
 */
import type { SearchDb } from '@al-ummah/shared-types';

/** Longer than one step takes (a step is bounded to a few pages / statements), short enough to recover from a crash. */
export const PASS_LEASE_MS = 5 * 60 * 1000;

export const searchPassLeaseKey = (entity: string) => `lease:search-pass:${entity}`;
export const ADMIN_LISTS_LEASE_KEY = 'lease:admin-lists';

async function acquire(db: SearchDb, key: string, now: number, ttlMs: number): Promise<number | null> {
  const outcome = (await db
    .prepare(
      `INSERT INTO search_meta (key, value, updated_at) VALUES (?, 'lease', ?)
       ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at WHERE search_meta.updated_at < ?`,
    )
    .bind(key, now, now - ttlMs)
    .run()) as { meta?: { changes?: number } };
  return Number(outcome?.meta?.changes) > 0 ? now : null;
}

async function release(db: SearchDb, key: string, acquiredAt: number): Promise<void> {
  await db.prepare('DELETE FROM search_meta WHERE key = ? AND updated_at = ?').bind(key, acquiredAt).run();
}

/** Run `task` holding the lease named `key`; null (task not run) while another holder has it. */
export async function withPassLease<T>(db: SearchDb, key: string, task: () => Promise<T>, now = Date.now(), ttlMs = PASS_LEASE_MS): Promise<T | null> {
  const lease = await acquire(db, key, now, ttlMs);
  if (lease === null) return null;
  try {
    return await task();
  } finally {
    await release(db, key, lease);
  }
}
