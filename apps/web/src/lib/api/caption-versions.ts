'use server';

/**
 * Caption versions (AUN-CAPTIONS): Studio's server actions over
 * /api/videos/:videoId/captions/versions, the transcription jobs and caption minutes
 * (/captions/jobs, /captions/minutes) and the Quran passage API.
 */
import type { CaptionCue, CaptionJob, CaptionMinutesUsage, CaptionVersion, CaptionVersionDetail } from '@al-ummah/shared-types';
import { buildApiUrl } from './api-client';
import { getServerAuthContext } from './server-auth';
import { logger } from '@/lib/logger-server';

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
      if (res.status >= 500) logger.error('[Captions] Request failed', { path, status: res.status, error: json.error });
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
    logger.error('[Captions] Request error', { path, error: error instanceof Error ? error.message : String(error) });
    return { ok: false, status: 0, error: 'network' };
  }
}

const base = (videoId: string) => `/api/videos/${encodeURIComponent(videoId)}/captions`;
const versionPath = (videoId: string, versionId: string) => `${base(videoId)}/versions/${encodeURIComponent(versionId)}`;

/** Every caption version of the video in every language, newest first, with the runs at work and those that failed. */
export async function listCaptionVersions(videoId: string): Promise<ActionResult<{ versions: CaptionVersion[] }>> {
  return call(`${base(videoId)}/versions`);
}

export async function getCaptionVersion(videoId: string, versionId: string): Promise<ActionResult<CaptionVersionDetail>> {
  return call(versionPath(videoId, versionId));
}

/** Saves over `baseVersion`; 409 `draft_conflict` (with the current `version`) when it changed meanwhile. */
export async function saveCaptionVersion(videoId: string, versionId: string, baseVersion: number, cues: CaptionCue[]): Promise<ActionResult<CaptionVersion>> {
  return call(versionPath(videoId, versionId), { method: 'PUT', body: { baseVersion, cues } });
}

/** 409 `version_published` for the one viewers see. */
export async function deleteCaptionVersion(videoId: string, versionId: string): Promise<ActionResult<unknown>> {
  return call(versionPath(videoId, versionId), { method: 'DELETE' });
}

/** Makes it the one viewers see in its language; the one before stays as a version. */
export async function publishCaptionVersion(videoId: string, versionId: string, baseVersion: number): Promise<ActionResult<{ version: CaptionVersion }>> {
  return call(`${versionPath(videoId, versionId)}/publish`, { method: 'POST', body: { baseVersion } });
}

export async function unpublishCaptionVersion(videoId: string, versionId: string): Promise<ActionResult<{ version: CaptionVersion }>> {
  return call(`${versionPath(videoId, versionId)}/unpublish`, { method: 'POST' });
}

/** Whether the video review's automatic transcript is there to use. */
export async function getReviewTranscript(videoId: string): Promise<ActionResult<{ transcriptAvailable: boolean }>> {
  return call(`${base(videoId)}/drafts`);
}

/** Makes a new version of the video review's automatic transcript (queued). `requestId`: one per press. */
export async function claimReviewTranscript(videoId: string, language: string, requestId: string): Promise<ActionResult<{ status: 'queued'; versionId: string; number: number }>> {
  return call(`/api/videos/${encodeURIComponent(videoId)}/review/transcript/claim`, { method: 'POST', body: { language, requestId } });
}

/** What Studio shows of a transcription job */
export type CaptionJobView = Pick<CaptionJob, 'id' | 'videoId' | 'kind' | 'sourceLanguage' | 'language' | 'versionId' | 'status' | 'progress' | 'minutesReserved' | 'minutesCharged' | 'linesNeedingReview' | 'waived' | 'error' | 'createdAt' | 'updatedAt' | 'finishedAt'>;

const jobsBase = (videoId: string) => `/api/videos/${encodeURIComponent(videoId)}/captions/jobs`;

/** The video's recent transcription jobs, newest first. */
export async function listCaptionJobs(videoId: string): Promise<ActionResult<{ jobs: CaptionJobView[] }>> {
  return call(jobsBase(videoId));
}

/**
 * Transcribe the video in `language`, as a new version. `requestId`: one per press; the same one again
 * answers with the same run (`existing`). Refusals: 402 `upgrade_required` (details: minutesNeeded,
 * usage), 409 `video_not_ready`, 503 while transcription is switched off.
 */
export async function startCaptionJob(videoId: string, language: string, requestId: string): Promise<ActionResult<{ job: CaptionJobView; existing: boolean }>> {
  return call(jobsBase(videoId), { method: 'POST', body: { language, requestId } });
}

/** Cancel a job; its minutes come back. 409 `job_finishing` while its text is being written. */
export async function cancelCaptionJob(videoId: string, jobId: string): Promise<ActionResult<{ job: CaptionJobView }>> {
  return call(`${jobsBase(videoId)}/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
}

/**
 * Translate a version into `languages` (AUN-CAPTIONS §3.3), each a job that ends with a new version to
 * review. Without `sourceVersionId` it is the published version of `sourceLanguage`, else the newest.
 * Refusals: 402 `upgrade_required` (details: minutesNeeded, usage; nothing starts), 404
 * `source_missing`, 404 `feature_off` (translation switched off).
 */
export async function startCaptionTranslation(videoId: string, source: { language: string; versionId?: string }, languages: string[], requestId: string): Promise<ActionResult<{ jobs: CaptionJobView[] }>> {
  return call(`${base(videoId)}/translations`, { method: 'POST', body: { sourceLanguage: source.language, ...(source.versionId ? { sourceVersionId: source.versionId } : {}), languages, requestId } });
}

/** The caller's caption minutes and what transcribing this video takes (null until its length is known). */
export async function getCaptionMinutes(videoId: string): Promise<ActionResult<{ usage: CaptionMinutesUsage; minutesNeeded: number | null; translation?: { languages: string[]; maxLanguages: number; existing: string[] } }>> {
  return call(`/api/videos/${encodeURIComponent(videoId)}/captions/minutes`);
}

/** The official text of a range (`67:1:1-67:5:12`, or whole ayat `3:166-167`). Public. */
export async function getQuranPassage(range: string): Promise<ActionResult<QuranPassage>> {
  return call(`/api/v1/quran/passage?range=${encodeURIComponent(range)}`, { auth: false });
}
