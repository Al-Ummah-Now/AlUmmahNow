import { hex, sha256 } from '../attestation/encoding';
import { matchDuplicateEvidence, type DuplicateEvidence } from './evidence';
import { indexFuzzyDuplicateGroup } from './group-index';

const PAGE_SIZE = 12;

interface Candidate {
  video_id: string;
  channel_id: string;
  evidence_revision: string;
  evidence_json: string;
  content_hash: string | null;
  import_source: string | null;
  fingerprint: string | null;
  duration_bucket: number | null;
}

const COLUMNS = 'video_id, channel_id, evidence_revision, evidence_json, content_hash, import_source, fingerprint, duration_bucket';

async function candidatePage(db: D1Database, row: Candidate, cursor: string): Promise<Candidate[]> {
  const statements: D1PreparedStatement[] = [];
  for (const column of ['content_hash', 'import_source', 'fingerprint'] as const) {
    if (row[column] == null) continue;
    statements.push(db.prepare(
      `SELECT ${COLUMNS} FROM duplicate_evidence WHERE ${column} = ? AND video_id > ? ORDER BY video_id LIMIT ?`,
    ).bind(row[column], cursor, PAGE_SIZE));
  }
  if (row.duration_bucket != null) {
    // One equality probe per duration bucket keeps each query ordered within its index.
    for (const bucket of [row.duration_bucket - 1, row.duration_bucket, row.duration_bucket + 1]) {
      statements.push(db.prepare(
        `SELECT ${COLUMNS} FROM duplicate_evidence WHERE duration_bucket = ? AND video_id > ? ORDER BY video_id LIMIT ?`,
      ).bind(bucket, cursor, PAGE_SIZE));
    }
  }
  if (!statements.length) return [];
  const pages = await db.batch<Candidate>(statements);
  const unique = new Map<string, Candidate>();
  for (const page of pages) {
    for (const candidate of page.results) unique.set(candidate.video_id, candidate);
  }
  return [...unique.values()]
    .sort((left, right) => left.video_id < right.video_id ? -1 : 1)
    .slice(0, PAGE_SIZE);
}

/** Advance one bounded page. A replay writes the same pair IDs and revision. */
export async function scanDuplicateEvidencePage(
  db: D1Database,
  videoId: string,
  cursor = '',
): Promise<{ nextCursor: string | null; processed: number }> {
  const row = await db.prepare(`SELECT ${COLUMNS} FROM duplicate_evidence WHERE video_id = ?`).bind(videoId).first<Candidate>();
  if (!row) return { nextCursor: null, processed: 0 };
  const candidates = await candidatePage(db, row, cursor);
  const evidence = JSON.parse(row.evidence_json) as DuplicateEvidence;
  const writes: D1PreparedStatement[] = [];
  const groups: Array<{ left: Candidate; right: Candidate; confidence: 'likely' | 'possible' }> = [];
  const now = new Date().toISOString();
  for (const candidate of candidates) {
    if (candidate.video_id === videoId) continue;
    const match = matchDuplicateEvidence(evidence, JSON.parse(candidate.evidence_json) as DuplicateEvidence);
    if (!match) continue;
    const [left, right] = videoId < candidate.video_id ? [row, candidate] : [candidate, row];
    if (match.confidence !== 'exact') groups.push({ left, right, confidence: match.confidence });
    const revision = hex(await sha256(JSON.stringify([left.evidence_revision, right.evidence_revision, match])));
    writes.push(db.prepare(`
      INSERT INTO duplicate_pairs (
        left_id, right_id, left_channel_id, right_channel_id, confidence, signals_json,
        left_evidence_revision, right_evidence_revision, revision, updated_at
      )
      SELECT l.video_id, r.video_id, l.channel_id, r.channel_id, ?, ?, l.evidence_revision, r.evidence_revision, ?, ?
      FROM duplicate_evidence l JOIN duplicate_evidence r ON r.video_id = ?
      WHERE l.video_id = ? AND l.evidence_revision = ? AND r.evidence_revision = ?
      ON CONFLICT(left_id, right_id) DO UPDATE SET
        left_channel_id = excluded.left_channel_id, right_channel_id = excluded.right_channel_id,
        confidence = excluded.confidence, signals_json = excluded.signals_json,
        left_evidence_revision = excluded.left_evidence_revision, right_evidence_revision = excluded.right_evidence_revision,
        revision = excluded.revision, updated_at = excluded.updated_at
    `).bind(
      match.confidence, JSON.stringify(match.signals), revision, now,
      right.video_id, left.video_id, left.evidence_revision, right.evidence_revision,
    ));
  }
  if (writes.length) await db.batch(writes);
  for (const { left, right, confidence } of groups) {
    await indexFuzzyDuplicateGroup(db,
      { videoId: left.video_id, channelId: left.channel_id, evidenceRevision: left.evidence_revision },
      { videoId: right.video_id, channelId: right.channel_id, evidenceRevision: right.evidence_revision },
      confidence,
    );
  }
  return {
    nextCursor: candidates.length === PAGE_SIZE ? candidates[PAGE_SIZE - 1].video_id : null,
    processed: candidates.filter((candidate) => candidate.video_id !== videoId).length,
  };
}
