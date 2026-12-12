import { can } from '@al-ummah/shared-types';
import { hex, sha256 } from '../attestation/encoding';
import { duplicateChannelRole } from './access';
import { duplicateGroupVideoIds, type DuplicateActor } from './groups';
import { DuplicateVideoBusy, withDuplicateVideoLeases } from './leases';
import type { DuplicateJobEnv } from './jobs';
import { DuplicateRequestError } from './manage-removal';

export async function duplicateDecision(
  env: DuplicateJobEnv, actor: DuplicateActor, operation: 'keep' | 'dismiss',
  groupId: string, key: string, body: unknown, apply: () => Promise<unknown>,
): Promise<unknown> {
  if (!actor.staff) {
    const group = await env.SEARCH_DB.prepare('SELECT channel_id FROM duplicate_groups WHERE id = ?')
      .bind(groupId).first<{ channel_id: string | null }>();
    const role = group?.channel_id ? await duplicateChannelRole(env, group.channel_id, actor.id) : null;
    if (!can(role, 'video.view_private')) throw new DuplicateRequestError(404, 'not_found');
    if (!can(role, 'video.edit')) throw new DuplicateRequestError(403, 'forbidden');
  }

  return duplicateRequestOnce(env, actor, [operation, groupId], key, body, async () => {
    const ids = await duplicateGroupVideoIds(env, groupId);
    try {
      return await withDuplicateVideoLeases(env.SEARCH_DB, ids, apply);
    } catch (error) {
      if (!(error instanceof DuplicateVideoBusy)) throw error;
      const active = await env.SEARCH_DB.prepare(`
        SELECT r.job_id FROM duplicate_removals r JOIN admin_jobs j ON j.id = r.job_id
        WHERE r.state = 'pending' AND j.actor_id = ? AND r.video_id IN (SELECT value FROM json_each(?))
        LIMIT 1
      `).bind(actor.id, JSON.stringify(ids)).first<{ job_id: string }>();
      throw new DuplicateRequestError(409, 'job_in_progress', active?.job_id);
    }
  });
}

export async function duplicateRequestOnce<T>(
  env: DuplicateJobEnv, actor: DuplicateActor, operation: string[], key: string, body: unknown, apply: () => Promise<T>,
): Promise<T> {
  const db = env.SEARCH_DB;
  const scope = [actor.id, JSON.stringify([actor.staff, ...operation]), key];
  const now = new Date().toISOString();
  const digest = hex(await sha256(JSON.stringify(body)));
  const pending = crypto.randomUUID();
  const expires = new Date(Date.now() + 60_000).toISOString();
  const reserved = await db.prepare(`
    INSERT INTO duplicate_requests (actor_id, operation, request_key, payload_digest, response_json, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(actor_id, operation, request_key) DO UPDATE SET
      payload_digest = excluded.payload_digest, response_json = excluded.response_json, expires_at = excluded.expires_at
    WHERE duplicate_requests.expires_at <= ?
  `).bind(...scope, digest, pending, expires, now).run();
  if (!reserved.meta.changes) {
    const existing = await db.prepare(`
      SELECT payload_digest, response_json FROM duplicate_requests
      WHERE actor_id = ? AND operation = ? AND request_key = ?
    `).bind(...scope).first<{ payload_digest: string; response_json: string }>();
    if (!existing || existing.payload_digest !== digest) throw new DuplicateRequestError(409, 'idempotency_conflict');
    if (!existing.response_json.startsWith('{')) throw new DuplicateRequestError(409, 'job_in_progress');
    return JSON.parse(existing.response_json);
  }
  let result: T;
  try {
    result = await apply();
  } catch (error) {
    await db.prepare(`
      DELETE FROM duplicate_requests WHERE actor_id = ? AND operation = ? AND request_key = ? AND response_json = ?
    `).bind(...scope, pending).run();
    throw error;
  }
  const retainUntil = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();
  await db.prepare(`
    UPDATE duplicate_requests SET response_json = ?, expires_at = ?
    WHERE actor_id = ? AND operation = ? AND request_key = ? AND response_json = ?
  `).bind(JSON.stringify(result), retainUntil, ...scope, pending).run();
  return result;
}
