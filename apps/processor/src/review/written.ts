/**
 * One result for a video's text: AI moderation checks every title when it is saved, by the same rules (../text-check).
 * The video review takes that result over instead of asking again, and its findings carry the signal they are from, so
 * a flag is shown and answered once.
 */
import { aiFound, type D1Database, type ReviewFinding, type VideoReviewScanPayload } from '@al-ummah/shared-types';
import { textHash } from '../moderation/answers';
import { loadConfig, PROMPT_VERSION } from '../moderation/config';
import { normalizeText } from '../moderation/text';
import { sharedCategory } from '../moderation/written';
import { plainText } from '../text-check/rules';
import { isSilenced, type Silenced } from './looks';
import { locateQuote, passageOfText } from './words';

/** A text sent less than this ago may still be with AI moderation */
const SOON_MS = 2 * 60_000;

interface Env {
  REPORTS_DB: D1Database;
  AI_MODERATION_ENABLED?: string | undefined;
  SEARCH_DB?: unknown;
}

/** What AI moderation found in this very text; 'soon' while it is being checked; null when the review has to check it. */
export async function writtenResult(env: Env, p: VideoReviewScanPayload, silenced: Silenced | undefined, now = Date.now()): Promise<ReviewFinding[] | 'soon' | null> {
  if ((p.subject && p.subject !== 'video') || !p.metadataText.trim()) return null;
  const hash = await textHash({ surface: 'video_metadata', subjectId: p.videoId }, normalizeText(p.metadataText));
  const signal = await env.REPORTS_DB.prepare(
    "SELECT id, models, found_json FROM moderation_signals WHERE subject_type = 'video' AND subject_id = ? AND text_hash = ? AND prompt_version = ? AND decision <> 'skipped' AND found_json IS NOT NULL ORDER BY created_at DESC LIMIT 1",
  )
    .bind(p.videoId, hash, PROMPT_VERSION)
    .first<{ id: string; models: string | null; found_json: string }>();
  if (!signal) {
    const sent = p.trigger === 'metadata_edit' && now - Date.parse(p.queuedAt) < SOON_MS;
    return sent && (await loadConfig(env)).enabled ? 'soon' : null;
  }
  const text = plainText(p.metadataText);
  const { words } = passageOfText(text);
  const findings: ReviewFinding[] = [];
  for (const f of aiFound(signal.found_json)) {
    const category = sharedCategory(f.category);
    const at = await locateQuote(f.quote, words);
    if (isSilenced(silenced, category, at?.hash)) continue;
    findings.push({ source: 'metadata', category, score: f.score, firstScore: f.firstScore, text, model: signal.models ?? 'unknown', rationale: f.rationale, field: f.field, signalId: signal.id, ...(at ? { quote: at.quote, contentHash: at.hash } : {}) });
  }
  return findings;
}

/** The channel's name; undefined when it is not known. */
export async function channelName(env: Env, channelId: string | undefined): Promise<string | undefined> {
  const db = env.SEARCH_DB as D1Database | undefined;
  if (!db || !channelId) return undefined;
  const row = await db.prepare("SELECT admin_title AS name FROM content_ownership WHERE kind = 'channel' AND id = ?").bind(channelId).first<{ name: string | null }>().catch(() => null);
  return row?.name ?? undefined;
}
