'use server';

/**
 * Caption drafts (AUN-CAPTIONS): Studio's server actions over
 * /api/videos/:videoId/captions/drafts, the transcription jobs and caption minutes
 * (/captions/jobs, /captions/minutes) and the Quran passage API.
 */
import type { CaptionCue, CaptionDraft, CaptionJob, CaptionMinutesUsage } from '@al-ummah/shared-types';
import { buildApiUrl } from './api-client';
import { getServerAuthContext } from './server-auth';
import { logger } from '@/lib/logger-server';

export interface CaptionDraftSummary {
  language: string;
  version: number;
  kind: CaptionDraft['kind'];
  origin: CaptionDraft['origin'];
  edited: boolean;
  cues: number;
  pendingQuran: number;
  linesNeedingReview?: number;
  updatedAt: string;
  /** A machine translation: the draft and version it was made from */
  sourceLanguage?: string;
  sourceVersion?: number;
  publishedVersion?: number;
  publishedAt?: string;
  /** Whether the language's machine track is live */
  track: 'none' | 'machine';
  /** The creator's own track of the language is live beside it */
  creatorTrack?: boolean;
}

export type CaptionDraftDetail = Omit<CaptionDraftSummary, 'cues'> & {
  cues: CaptionCue[];
  cueCount: number;
  /** A translated draft with Quran: the Quran Foundation translation its viewers see there */
  quranEdition?: { name: string } | null;
};

export interface QuranPassage {
  range: string;
  label: string;
  surah: { number: number; nameArabic: string; nameSimple: string };
  ayat: Array<{ ayah: number; text: string; partial: boolean }>;
  quranComUrl: string;
}

/** A refusal keeps the body's other fields in `details` (a 402's `minutesNeeded` and `usage`). */
export type ActionResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string; version?: number; details?: Record<string, unknown> };

async function call<T>(path: string, init: { method?: string; body?: unknown; auth?: boolean } = {}): Promise<ActionResult<T>> {
  const auth = init.auth === false ? null : await getServerAuthContext();
  try {
    const res = await fetch(buildApiUrl(path), {
      method: init.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(auth?.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: T; error?: string; version?: number } & Record<string, unknown>;
    if (!res.ok || json.success === false) {
      if (res.status >= 500) logger.error('[CaptionDrafts] Request failed', { path, status: res.status, error: json.error });
      const { success: _success, error, version, ...details } = json;
      return {
        ok: false,
        status: res.status,
        // A switched-off feature answers 404 { code: 'feature_off' } with no message
        error: typeof error === 'string' ? error : typeof details.code === 'string' ? details.code : 'request_failed',
        ...(typeof version === 'number' ? { version } : {}),
        ...(Object.keys(details).length ? { details } : {}),
      };
    }
    return { ok: true, data: (json.data ?? (json as unknown)) as T };
  } catch (error) {
    logger.error('[CaptionDrafts] Request error', { path, error: error instanceof Error ? error.message : String(error) });
    return { ok: false, status: 0, error: 'network' };
  }
}

const base = (videoId: string) => `/api/videos/${encodeURIComponent(videoId)}/captions/drafts`;

export interface CaptionClaim {
  language: string;
  status: 'queued' | 'failed';
  requestedAt: string;
  error?: 'transcript_gone' | 'draft_exists' | 'failed';
}

export async function listCaptionDrafts(videoId: string): Promise<ActionResult<{ drafts: CaptionDraftSummary[]; claims: CaptionClaim[]; transcriptAvailable: boolean }>> {
  return call(base(videoId));
}

/** Use the video review's automatic transcript as a caption draft (queued). */
export async function claimReviewTranscript(videoId: string, language: string, replace = false): Promise<ActionResult<{ status: 'queued' }>> {
  return call(`/api/videos/${encodeURIComponent(videoId)}/review/transcript/claim`, { method: 'POST', body: { language, ...(replace ? { replace: true } : {}) } });
}

export async function getCaptionDraft(videoId: string, language: string): Promise<ActionResult<CaptionDraftDetail>> {
  return call(`${base(videoId)}/${encodeURIComponent(language)}`);
}

export async function saveCaptionDraft(videoId: string, language: string, baseVersion: number, cues: CaptionCue[]): Promise<ActionResult<CaptionDraftSummary>> {
  return call(`${base(videoId)}/${encodeURIComponent(language)}`, { method: 'PUT', body: { baseVersion, cues } });
}

export async function deleteCaptionDraft(videoId: string, language: string): Promise<ActionResult<unknown>> {
  return call(`${base(videoId)}/${encodeURIComponent(language)}`, { method: 'DELETE' });
}

export async function publishCaptionDraft(videoId: string, language: string, baseVersion: number): Promise<ActionResult<{ draft: CaptionDraftSummary }>> {
  return call(`${base(videoId)}/${encodeURIComponent(language)}/publish`, { method: 'POST', body: { baseVersion } });
}

/** What Studio shows of a transcription job */
export type CaptionJobView = Pick<CaptionJob, 'id' | 'videoId' | 'kind' | 'sourceLanguage' | 'language' | 'replace' | 'status' | 'progress' | 'minutesReserved' | 'minutesCharged' | 'linesNeedingReview' | 'waived' | 'error' | 'createdAt' | 'updatedAt' | 'finishedAt'>;

const jobsBase = (videoId: string) => `/api/videos/${encodeURIComponent(videoId)}/captions/jobs`;

/** The video's recent transcription jobs, newest first. */
export async function listCaptionJobs(videoId: string): Promise<ActionResult<{ jobs: CaptionJobView[] }>> {
  return call(jobsBase(videoId));
}

/**
 * Transcribe the video in `language`. `existing` is true when a job of that language was already
 * running. Refusals: 402 `upgrade_required` (details: minutesNeeded, usage), 409 `draft_exists` or
 * `video_not_ready`, 503 while transcription is switched off.
 */
export async function startCaptionJob(videoId: string, language: string, replace = false): Promise<ActionResult<{ job: CaptionJobView; existing: boolean }>> {
  return call(jobsBase(videoId), { method: 'POST', body: { language, ...(replace ? { replace: true } : {}) } });
}

/** Cancel a job; its minutes come back. 409 `job_finishing` while the draft is being written. */
export async function cancelCaptionJob(videoId: string, jobId: string): Promise<ActionResult<{ job: CaptionJobView }>> {
  return call(`${jobsBase(videoId)}/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
}

/**
 * Translate the `sourceLanguage` draft into `languages` (AUN-CAPTIONS §3.3), each a job that ends
 * with a machine-translation draft to review. Refusals: 402 `upgrade_required` (details:
 * minutesNeeded, usage; nothing starts), 409 `draft_exists` (details: language) unless `replace`,
 * 404 `source_missing`, 404 `feature_off` (translation switched off).
 */
export async function startCaptionTranslation(videoId: string, sourceLanguage: string, languages: string[], replace = false): Promise<ActionResult<{ jobs: CaptionJobView[] }>> {
  return call(`/api/videos/${encodeURIComponent(videoId)}/captions/translations`, { method: 'POST', body: { sourceLanguage, languages, ...(replace ? { replace: true } : {}) } });
}

/** The caller's caption minutes and what transcribing this video takes (null until its length is known). */
export async function getCaptionMinutes(videoId: string): Promise<ActionResult<{ usage: CaptionMinutesUsage; minutesNeeded: number | null; translation?: { languages: string[]; maxLanguages: number; existing: string[] } }>> {
  return call(`/api/videos/${encodeURIComponent(videoId)}/captions/minutes`);
}

/** The official text of a range (`67:1:1-67:5:12`, or whole ayat `3:166-167`). Public. */
export async function getQuranPassage(range: string): Promise<ActionResult<QuranPassage>> {
  return call(`/api/v1/quran/passage?range=${encodeURIComponent(range)}`, { auth: false });
}
