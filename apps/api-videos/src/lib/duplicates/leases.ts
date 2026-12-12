import type { SearchDb } from '@al-ummah/shared-types';

const LEASE_MS = 120_000;

export interface DuplicateVideoLease {
  token: string;
  renew: () => Promise<boolean>;
  assert: () => Promise<void>;
}

export class DuplicateVideoBusy extends Error {
  constructor() {
    super('Duplicate management is already updating this video');
  }
}

export async function withDuplicateVideoLeases<T>(
  db: SearchDb,
  videoIds: string[],
  action: (lease: DuplicateVideoLease) => Promise<T>,
): Promise<T> {
  const ids = [...new Set(videoIds)].sort();
  const token = crypto.randomUUID();
  const serialized = JSON.stringify(ids);
  const now = Date.now();
  // One statement grants the whole set only when there are no conflicting leases.
  await db.prepare(`
    INSERT INTO duplicate_video_leases(video_id, token, expires_at)
    SELECT requested.value, ?1, ?2 FROM json_each(?3) requested
    WHERE NOT EXISTS (
      SELECT 1 FROM json_each(?3) pending
      JOIN duplicate_video_leases held ON held.video_id = pending.value WHERE held.expires_at > ?4
    )
    ON CONFLICT(video_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
  `).bind(token, now + LEASE_MS, serialized, now).run();
  const ownsSet = async () => {
    const row = await db.prepare(`
      SELECT COUNT(*) AS count FROM json_each(?) requested
      JOIN duplicate_video_leases l ON l.video_id = requested.value
      WHERE l.token = ? AND l.expires_at > ?
    `).bind(serialized, token, Date.now()).first<{ count: number }>();
    return row?.count === ids.length;
  };
  const lease: DuplicateVideoLease = {
    token,
    assert: async () => {
      if (!(await ownsSet())) throw new DuplicateVideoBusy();
    },
    renew: async () => {
      const at = Date.now();
      await db.prepare(`
        UPDATE duplicate_video_leases SET expires_at = ?
        WHERE video_id IN (SELECT value FROM json_each(?)) AND token = ? AND expires_at > ?
      `).bind(at + LEASE_MS, serialized, token, at).run();
      return ownsSet();
    },
  };
  await lease.assert();
  try {
    return await action(lease);
  } finally {
    await db.prepare(`
      DELETE FROM duplicate_video_leases WHERE video_id IN (SELECT value FROM json_each(?)) AND token = ?
    `).bind(serialized, token).run();
  }
}
