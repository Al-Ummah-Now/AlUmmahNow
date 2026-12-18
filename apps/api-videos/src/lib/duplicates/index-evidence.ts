import { isVideoReady, isVideoRemoved, type VideoObject, type VideoR2State, type VideoVisibilityFields } from '@al-ummah/shared-types';
import { hex, sha256 } from '../attestation/encoding';
import type { DuplicateEvidence } from './evidence';
import { indexExactDuplicateGroups } from './group-index';
import type { DuplicateMediaEnv } from './media-evidence';

export type EvidenceVideo = VideoObject & VideoVisibilityFields & {
  abandoned?: unknown;
  r2?: VideoR2State;
  uploadFingerprint?: string;
  uploadRound?: number;
};

interface EvidenceRow {
  source_revision: string;
  content_hash: string | null;
  evidence_json: string;
}

interface EvidenceEnv extends DuplicateMediaEnv {
  SEARCH_DB: D1Database;
  MEDIA_ORIGINALS?: R2Bucket;
}

/**
 * The reads of a video's media, asked for only when the stored evidence cannot be reused. The scan job gives one
 * bounded read per delivery (scan-media.ts): a read it has not finished yet throws, and the job continues it in the
 * next delivery, where this runs again and gets the finished ones back from the job.
 */
export interface EvidenceMedia {
  /** SHA-256 of the kept original, or null when none is kept */
  digest(): Promise<string | null>;
  visual(): Promise<Pick<DuplicateEvidence, 'thumbnailHash' | 'keyframeHashes'>>;
  rendition(): Promise<DuplicateEvidence['rendition']>;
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

export function eligibleDuplicateVideo(video: EvidenceVideo): boolean {
  return !isVideoRemoved(video) && isVideoReady(video) && !video.abandoned &&
    !video.csamTakedown && !(Array.isArray(video.suspensionHolds) && video.suspensionHolds.length > 0);
}

/**
 * Refresh active metadata while reusing a digest tied to the current upload round.
 * `media: null` uses only stored evidence and metadata (the media could not be read within a worker's limits);
 * the visual revision is then left out, so a later scan reads the media again.
 */
export async function indexDuplicateEvidence(env: EvidenceEnv, video: EvidenceVideo, inputRevision: string, media: EvidenceMedia | null): Promise<DuplicateEvidence | null> {
  const readMedia = media !== null;
  const db = env.SEARCH_DB;
  const channelId = video.channelId;
  if (!channelId || !eligibleDuplicateVideo(video)) {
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
    : (media ? await media.digest() : null) ?? undefined;
  const durationSeconds = activeDuration(video.duration);
  const visualRevision = JSON.stringify([video.r2?.rev ?? null, video.thumbnailUrl, durationSeconds]);
  const previous = unchangedSource && cached?.evidence_json
    ? JSON.parse(cached.evidence_json) as DuplicateEvidence & { visualRevision?: string } : null;
  const visualKept = previous?.visualRevision === visualRevision;
  const visual = visualKept ? {
    thumbnailHash: previous.thumbnailHash, keyframeHashes: previous.keyframeHashes,
  } : media ? await media.visual() : {};
  const rendition = digest ? undefined : visualKept
    ? previous.rendition : media ? await media.rendition() : undefined;
  const evidence: DuplicateEvidence = {
    contentHash: digest || undefined,
    importSource: importIdentity(video),
    fingerprint: video.uploadFingerprint || undefined,
    titles: [video.title, video.titleLocalized?.en, video.titleLocalized?.ar].filter(
      (title): title is string => typeof title === 'string' && title.length > 0,
    ),
    durationSeconds,
    ...visual, rendition,
  };
  const evidenceJson = JSON.stringify({ ...evidence, ...(visualKept || readMedia ? { visualRevision } : {}) });
  const evidenceRevision = hex(await sha256(JSON.stringify([channelId, sourceRevision, evidenceJson])));
  await db.prepare(`
    INSERT INTO duplicate_evidence (
      video_id, channel_id, source_revision, input_revision, evidence_revision, content_hash, import_source, fingerprint,
      duration_bucket, evidence_json, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (video_id) DO UPDATE SET
      channel_id = excluded.channel_id,
      source_revision = excluded.source_revision,
      input_revision = excluded.input_revision,
      evidence_revision = excluded.evidence_revision,
      content_hash = excluded.content_hash,
      import_source = excluded.import_source,
      fingerprint = excluded.fingerprint,
      duration_bucket = excluded.duration_bucket,
      evidence_json = excluded.evidence_json,
      indexed_at = excluded.indexed_at
    WHERE CAST(duplicate_evidence.source_revision AS INTEGER) <= CAST(excluded.source_revision AS INTEGER)
  `).bind(
    video.id, channelId, sourceRevision, inputRevision, evidenceRevision, evidence.contentHash ?? null, evidence.importSource ?? null,
    evidence.fingerprint ?? null, durationSeconds === undefined ? null : Math.floor(durationSeconds),
    evidenceJson, new Date().toISOString(),
  ).run();
  await db.prepare(
    'DELETE FROM duplicate_group_members WHERE video_id = ? AND evidence_revision <> ? AND EXISTS (SELECT 1 FROM duplicate_evidence WHERE video_id = ? AND evidence_revision = ?)',
  ).bind(video.id, evidenceRevision, video.id, evidenceRevision).run();
  await indexExactDuplicateGroups(db, { videoId: video.id, channelId, evidenceRevision }, evidence);
  return evidence;
}

/** Pair decisions survive ordinary evidence refresh and trash for future rescans. */
export async function removeDuplicateEvidence(db: D1Database, videoId: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM duplicate_group_members WHERE video_id = ?').bind(videoId),
    db.prepare('DELETE FROM duplicate_evidence WHERE video_id = ?').bind(videoId),
  ]);
}
