import type { VideoObject } from '@al-ummah/shared-types';
import { hex, sha256 } from '../attestation/encoding';
import { hashStoredOriginal } from './hash-original';
import type { DuplicateEvidence } from './evidence';

type EvidenceVideo = VideoObject & {
  uploadFingerprint?: string;
  uploadRound?: number;
};

interface EvidenceRow {
  source_revision: string;
  content_hash: string | null;
  evidence_json: string;
}

interface EvidenceEnv {
  SEARCH_DB: D1Database;
  MEDIA_ORIGINALS?: R2Bucket;
}

function importIdentity(video: EvidenceVideo): string | undefined {
  const origin = video.importedFrom;
  if (origin?.platform === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(origin.videoId)) {
    return 'youtube:' + origin.videoId;
  }
  // Other import markers identify the feed, not the imported video.
  return undefined;
}

function activeDuration(seconds: number | undefined): number | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

/** Refresh active metadata while reusing a digest tied to the current upload round. */
export async function indexDuplicateEvidence(env: EvidenceEnv, video: EvidenceVideo): Promise<DuplicateEvidence | null> {
  const db = env.SEARCH_DB;
  const channelId = video.channelId;
  if (!channelId || video.isDeleted || video.isHidden ||
      (video.uploadStatus && !['ready', 'processing'].includes(video.uploadStatus))) {
    await removeDuplicateEvidence(db, video.id);
    return null;
  }
  const sourceRevision = String(video.uploadRound ?? 0);
  const cached = await db.prepare(
    'SELECT source_revision, content_hash, evidence_json FROM duplicate_evidence WHERE video_id = ?',
  ).bind(video.id).first<EvidenceRow>();
  const unchangedSource = cached?.source_revision === sourceRevision;
  const digest = unchangedSource && cached?.content_hash
    ? cached.content_hash
    : (env.MEDIA_ORIGINALS && await hashStoredOriginal(env.MEDIA_ORIGINALS, video.id))?.sha256;
  const durationSeconds = activeDuration(video.duration);
  const evidence: DuplicateEvidence = {
    contentHash: digest || undefined,
    importSource: importIdentity(video),
    fingerprint: video.uploadFingerprint || undefined,
    titles: [video.title, video.titleLocalized?.en, video.titleLocalized?.ar].filter(
      (title): title is string => typeof title === 'string' && title.length > 0,
    ),
    durationSeconds,
  };
  const evidenceJson = JSON.stringify(evidence);
  const evidenceRevision = hex(await sha256(JSON.stringify([channelId, sourceRevision, evidenceJson])));
  await db.prepare(`
    INSERT INTO duplicate_evidence (
      video_id, channel_id, source_revision, evidence_revision, content_hash, import_source, fingerprint,
      duration_bucket, evidence_json, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (video_id) DO UPDATE SET
      channel_id = excluded.channel_id,
      source_revision = excluded.source_revision,
      evidence_revision = excluded.evidence_revision,
      content_hash = excluded.content_hash,
      import_source = excluded.import_source,
      fingerprint = excluded.fingerprint,
      duration_bucket = excluded.duration_bucket,
      evidence_json = excluded.evidence_json,
      indexed_at = excluded.indexed_at
    WHERE CAST(duplicate_evidence.source_revision AS INTEGER) <= CAST(excluded.source_revision AS INTEGER)
  `).bind(
    video.id, channelId, sourceRevision, evidenceRevision, evidence.contentHash ?? null, evidence.importSource ?? null,
    evidence.fingerprint ?? null, durationSeconds === undefined ? null : Math.floor(durationSeconds),
    evidenceJson, new Date().toISOString(),
  ).run();
  return evidence;
}

/** Pair decisions survive ordinary evidence refresh and trash for future rescans. */
export async function removeDuplicateEvidence(db: D1Database, videoId: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM duplicate_pairs WHERE left_id = ?').bind(videoId),
    db.prepare('DELETE FROM duplicate_pairs WHERE right_id = ?').bind(videoId),
    db.prepare('DELETE FROM duplicate_evidence WHERE video_id = ?').bind(videoId),
  ]);
}
