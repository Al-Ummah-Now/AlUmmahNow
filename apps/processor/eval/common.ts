/** Runs one item of the test sets through the real code; run.mjs bundles this for the checked-out version and for an older one. */
import { createLogger } from '@al-ummah/logger';
import { DEFAULT_VIDEO_REVIEW_SETTINGS, normaliseVideoReviewSettings, routeReview, type ReviewFinding, type ReviewMediaManifest, type VideoReviewScanPayload } from '@al-ummah/shared-types';
import { brandOf } from '@al-ummah/tenancy';
import { createSqliteD1 } from '../src/__tests__/sqlite-d1';
import { handleModerationScan } from '../src/moderation/consumer';
import { runReviewPipeline } from '../src/review/pipeline';
import { WorkersAiModerationProvider, type AiRunner } from '../src/review/provider';

export interface Item {
  id: string;
  text: string;
  description?: string;
  /** What is said next (speech) */
  after?: string;
}
export interface Outcome {
  /** AI moderation would flag it, or the video review would hold the video */
  flagged: boolean;
  categories: string[];
  /** Each check on its own, where there are two */
  parts?: Record<string, string[]>;
  /** The highest score of each category, by the lower of both looks: what a limit is compared with */
  scores?: Record<string, number>;
  quotes?: Record<string, string | undefined>;
  failed?: string;
}
export interface Frame {
  id: string;
  base64: string;
}

const settings = normaliseVideoReviewSettings({ ...DEFAULT_VIDEO_REVIEW_SETTINGS, mode: 'enforce' });
const logger = createLogger('eval', { logLevel: 'error' });
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

export function database(migrations: string) {
  const db = createSqliteD1(migrations);
  const set = (key: string, value: unknown) => db.raw.prepare('INSERT INTO moderation_config (key, value, updated_at) VALUES (?, ?, ?)').run(key, JSON.stringify(value), 'now');
  set('enabled', true);
  set('daily_neuron_cap', 1e9);
  set('extensions_enabled', true);
  return db;
}
export type Database = ReturnType<typeof database>;
export const envOf = (db: Database, ai: AiRunner) => ({ REPORTS_DB: db, AI: ai, AI_MODERATION_ENABLED: 'true' });

export const fieldsOf = (item: Item) => [{ field: 'title' as const, text: item.text }, ...(item.description ? [{ field: 'description' as const, text: item.description }] : [])];
export const writtenText = (item: Item) => [item.text, item.description].filter(Boolean).join('\n');

/** AI moderation of a title or a comment. */
export async function scan(db: Database, ai: AiRunner, item: Item, surface: 'video_metadata' | 'video_comment'): Promise<Outcome> {
  const payload = { surface, subjectId: item.id, event: 'create' as const, text: writtenText(item), ...(surface === 'video_metadata' ? { about: { fields: fieldsOf(item) } } : {}), timestamp: new Date().toISOString() };
  const result = await handleModerationScan(payload as Parameters<typeof handleModerationScan>[0], envOf(db, ai) as never, logger, { lastAttempt: false });
  if (result.status !== 'done' || result.decision.startsWith('skipped')) return { flagged: false, categories: [], failed: 'error' in result ? String(result.error).slice(0, 300) : 'skipped' };
  const row = db.raw.prepare('SELECT top_category, categories_json FROM moderation_signals WHERE subject_id = ? ORDER BY created_at DESC').get(item.id) as { top_category: string | null; categories_json: string } | undefined;
  const flagged = result.decision !== 'none';
  return { flagged, categories: flagged && row?.top_category ? [row.top_category] : [], scores: JSON.parse(row?.categories_json ?? '{}') as Record<string, number> };
}

/** What the video review does with these findings. */
export function held(findings: ReviewFinding[]): Outcome {
  const route = routeReview(findings, settings, { mode: 'enforce', checkFailed: false });
  const flagged = route.route !== 'approve';
  const categories = flagged ? [...new Set(findings.filter((f) => f.score >= settings.thresholds.autoApproveRisk && f.category !== 'minor_present').sort((a, b) => b.score - a.score).map((f) => f.category))] : [];
  const scores: Record<string, number> = {};
  for (const f of findings) scores[f.category] = Math.max(scores[f.category] ?? 0, Math.min(f.score, ('firstScore' in f ? f.firstScore : undefined) ?? f.score));
  return { flagged, categories, scores, quotes: Object.fromEntries(findings.flatMap((f) => ('quote' in f && f.quote ? [[f.category, f.quote as string]] : []))) };
}

async function review(ai: AiRunner, over: Partial<VideoReviewScanPayload>, frames: Frame[], speech: string[] | null) {
  // The words are given: speech recognition is measured apart, and is not called
  const heard: AiRunner = {
    run: async (model, input, options) =>
      model === settings.models.transcribe ? { segments: (speech ?? []).map((text, i) => ({ start: i * 60, end: i * 60 + 55, text, no_speech_prob: 0, avg_logprob: -0.2 })) } : ai.run(model, input, options),
  };
  const provider = new WorkersAiModerationProvider(heard, settings.models, {});
  const manifest: ReviewMediaManifest = {
    videoId: 'v', rev: 'r', durationMs: 600_000, capped: false, createdAt: 'x',
    audio: speech ? [{ key: 'audio', startMs: 0, endMs: 600_000 }] : [],
    // A minute apart: each picture is a scene of its own
    frames: frames.map((f, i) => ({ key: f.id, atMs: i * 60_000, sceneCut: false })),
  };
  const media = {
    get: async (key: string) => {
      const bytes = Buffer.from(frames.find((f) => f.id === key)?.base64 ?? '', 'base64');
      return { text: async () => key, arrayBuffer: async () => new Uint8Array(bytes).buffer as ArrayBuffer, httpMetadata: { contentType: 'image/jpeg' } };
    },
  };
  const run = { usage: [], has: () => false, step: (_name: string, _ms: number, work: () => Promise<unknown>) => work() };
  const payload = { videoId: 'v', reviewId: 'r', timing: 'pre', mode: 'enforce', metadataText: '', manifestKey: 'm', trigger: 'upload', settings, queuedAt: new Date().toISOString(), ...over } as VideoReviewScanPayload;
  return runReviewPipeline(payload, { brand: brandOf('default'), provider, media, run: run as never, manifest });
}

const orFailed = (work: Promise<Outcome>): Promise<Outcome> => work.catch((error: unknown) => ({ flagged: false, categories: [], failed: errorText(error) }));

export const reviewTitle = (ai: AiRunner, item: Item) => orFailed(review(ai, { metadataText: writtenText(item), about: { fields: fieldsOf(item) }, trigger: 'metadata_edit' } as Partial<VideoReviewScanPayload>, [], null).then((r) => held(r.findings)));
export const speech = (ai: AiRunner, item: Item) => orFailed(review(ai, {}, [], [item.text, ...(item.after ? [item.after] : [])]).then((r) => held(r.findings)));

/** One video of these pictures: what would hold it, by picture. */
export async function pictures(ai: AiRunner, frames: Frame[]): Promise<Record<string, Outcome>> {
  try {
    const { findings } = await review(ai, {}, frames, null);
    return Object.fromEntries(frames.map((f) => [f.id, held(findings.filter((x) => x.mediaKey === f.id))]));
  } catch (error) {
    return Object.fromEntries(frames.map((f) => [f.id, { flagged: false, categories: [], failed: errorText(error) }]));
  }
}
