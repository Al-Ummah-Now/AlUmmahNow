import type { DuplicateConfidence, DuplicateSignal } from '@al-ummah/shared-types';
import { hex, sha256 } from '../attestation/encoding';
import type { DuplicateEvidence } from './evidence';

export interface IndexedMember {
  videoId: string;
  channelId: string;
  evidenceRevision: string;
}

export const localGroupScope = (channel: string, staff: boolean) => (staff ? 'admin:' : 'studio:') + channel;
export const CROSS_CHANNEL_SCOPE = 'admin:cross-channel';

async function writeGroup(
  db: D1Database,
  scope: string,
  channelId: string | null,
  key: string,
  confidence: DuplicateConfidence,
  signal: DuplicateSignal | null,
  members: readonly IndexedMember[],
): Promise<void> {
  const row = await db.prepare(`
    INSERT INTO duplicate_groups(id, scope_key, channel_id, group_key, confidence, signal)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_key, group_key) DO UPDATE SET confidence = excluded.confidence
    RETURNING id
  `).bind(crypto.randomUUID(), scope, channelId, key, confidence, signal).first<{ id: string }>();
  if (!row) throw new Error('Duplicate group could not be recorded');
  await db.batch(members.map(({ videoId, channelId, evidenceRevision }) => db.prepare(`
    INSERT INTO duplicate_group_members(group_id, video_id, channel_id, evidence_revision)
    SELECT ?, video_id, channel_id, evidence_revision
    FROM duplicate_evidence
    WHERE video_id = ? AND channel_id = ? AND evidence_revision = ?
    ON CONFLICT(group_id, video_id) DO UPDATE SET
      channel_id = excluded.channel_id, evidence_revision = excluded.evidence_revision
  `).bind(row.id, videoId, channelId, evidenceRevision)));
}

export async function indexExactDuplicateGroups(db: D1Database, member: IndexedMember, evidence: DuplicateEvidence): Promise<void> {
  const signals = [
    ['content_hash', evidence.contentHash],
    ['import_source', evidence.importSource],
  ] as const;
  for (const [signal, identity] of signals) {
    if (!identity) continue;
    const key = hex(await sha256(JSON.stringify([signal, identity])));
    for (const staff of [false, true]) {
      await writeGroup(db, localGroupScope(member.channelId, staff), member.channelId, key, 'exact', signal, [member]);
    }
    await writeGroup(db, CROSS_CHANNEL_SCOPE, null, key, 'exact', signal, [member]);
  }
}

export async function indexFuzzyDuplicateGroup(
  db: D1Database, left: IndexedMember, right: IndexedMember, confidence: 'likely' | 'possible',
): Promise<void> {
  const key = hex(await sha256(JSON.stringify([left.videoId, right.videoId])));
  if (left.channelId === right.channelId) {
    for (const staff of [false, true]) {
      await writeGroup(db, localGroupScope(left.channelId, staff), left.channelId, key, confidence, null, [left, right]);
    }
  } else {
    await writeGroup(db, CROSS_CHANNEL_SCOPE, null, key, confidence, null, [left, right]);
  }
}
