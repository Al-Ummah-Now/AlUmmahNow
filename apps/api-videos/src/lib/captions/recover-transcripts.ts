/**
 * Brings back on-device transcripts whose claim was lost, admin job 'captions.recover-transcripts'.
 *
 * From v2026.12.28.5 until the caption worker was fixed, the first on-device transcript of a language was
 * stored at the language's own place and queued with its version, a form the worker dropped. Its version
 * then waits, or was settled as failed (versionAdopt.ts settleRuns), and nothing but the row and the stored
 * transcript say so. The job reads the rows of on-device versions without a text, and queues a transcript
 * again when the one at the language's place is that version's (`content_hash`).
 *
 * It is queued from the version's own place, which every worker since versions takes, so it does not matter
 * whether the fixed worker is live yet. The copy at the language's place goes last: while it is there the
 * work is not done and a step may repeat it (the version's text is written once whatever happens), and
 * without it nothing is queued again.
 *
 * The cron queues the job once. It goes over the rows at once, and again an hour later for what was sent
 * while this release went out. Failures are tried again like every admin job's, then flagged with Retry.
 */
import { captionClaimStateKey, onDeviceTranscriptKey, type AdminJob, type CaptionClaimState, type VideoObject } from '@al-ummah/shared-types';
import { createJob, flagAdminJobFailed, type JobEnv, type JobOutcome } from '../admin/jobs';
import { logger } from '../logger';
import R2Repository, { CREATE_ONLY } from '../r2Repo';
import { claimMessage } from './claim';
import { CLAIM_STALE_MS } from './versionAdopt';
import { completeVersion, restartClaimedVersion, sha256Hex, versionsDb, type CaptionVersionsEnv, type VersionRow } from './versions';

export const RECOVER_TRANSCRIPTS_JOB_ID = 'captions-recover-transcripts-1';
const DONE = `captions:recover-transcripts:${RECOVER_TRANSCRIPTS_JOB_ID}`;
const PER_STEP = 20;
/** Rows of the last moments of the release before are old enough by then. */
const SECOND_LOOK_SECONDS = 3600;
const JSON_FILE = { httpMetadata: { contentType: 'application/json' } };

export type RecoverEnv = CaptionVersionsEnv & { queue: { send(m: unknown): Promise<unknown> } };

/** Cron: queues the job if it never ran. Returns the job it started. */
export async function startTranscriptRecoveryOnce(env: JobEnv): Promise<AdminJob | null> {
	if (!env.SEARCH_DB || !env.ADMIN_JOBS_QUEUE) return null;
	const known = await env.SEARCH_DB
		.prepare('SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM search_meta WHERE key = ?) OR EXISTS (SELECT 1 FROM admin_jobs WHERE id = ?)')
		.bind(DONE, RECOVER_TRANSCRIPTS_JOB_ID)
		.first();
	if (known) return null;
	const job = await createJob(env, { id: RECOVER_TRANSCRIPTS_JOB_ID, kind: 'captions.recover-transcripts', targetKind: 'video', targetId: 'caption-transcripts', actorId: 'system' });
	// The queue refused it: failed already, with nobody to say so
	if (job.status === 'failed') flagAdminJobFailed(env, job, job.lastError ?? 'Could not queue the job');
	return job;
}

/** `ready`: it has its text. `other`: its transcript is at its own place, or its video is deleted: not this job's. `gone`: no transcript of it is stored. */
type Recovered = 'recovered' | 'ready' | 'other' | 'gone';

async function recover(env: RecoverEnv, row: VersionRow, now: Date): Promise<Recovered> {
	if (await completeVersion(env, row)) return 'ready';
	const video = await new R2Repository<VideoObject>(env.videos).getObject(row.video_id);
	if (!video || video.isDeleted) return 'other';
	const shared = onDeviceTranscriptKey(row.video_id, row.language);
	const own = onDeviceTranscriptKey(row.video_id, row.language, row.id);
	const stored = await env.subtitles.get(shared);
	const transcript = await stored?.text();
	if (!stored || transcript === undefined || (await sha256Hex(transcript)) !== row.content_hash) return (await env.subtitles.head(own)) ? 'other' : 'gone';

	await env.subtitles.put(own, transcript, { ...JSON_FILE, onlyIf: CREATE_ONLY });
	const at = now.toISOString();
	const state: CaptionClaimState = { language: row.language, status: 'queued', requestedAt: at, requestedBy: '', versionId: row.id };
	await env.subtitles.put(captionClaimStateKey({ videoId: row.video_id, language: row.language, versionId: row.id }), JSON.stringify(state), JSON_FILE);
	await restartClaimedVersion(env, row.id, at);
	await env.queue.send(
		claimMessage(
			{
				videoId: row.video_id,
				language: row.language,
				transcriptKey: own,
				source: 'on_device',
				engine: { provider: row.provider ?? 'on-device', ...(row.model ? { model: row.model } : {}) },
				requestedBy: row.created_by ?? '',
				versionId: row.id,
			},
			now,
		),
	);
	await env.subtitles.delete(shared);
	logger.info('[CaptionVersions] A lost on-device transcript was queued again', { videoId: row.video_id, language: row.language, versionId: row.id });
	return 'recovered';
}

interface Params {
	/** Second look */
	again?: boolean;
	after?: string;
	recovered?: number;
	gone?: number;
	failed?: number;
	error?: string;
}

/** One step: some of the rows. One that fails does not hold up the rest. */
export async function runTranscriptRecoveryStep(env: RecoverEnv, job: Pick<AdminJob, 'params'>, now = new Date()): Promise<JobOutcome> {
	const { again = false, after = '', ...so } = job.params as Params;
	let { recovered = 0, gone = 0, failed = 0, error: firstError } = so;
	const db = versionsDb(env);
	const { results: rows } = await db
		.prepare(
			`SELECT * FROM caption_versions WHERE id > ? AND kind = 'device' AND job_id IS NULL AND state <> 'ready' AND content_hash IS NOT NULL AND created_at < ?
			 ORDER BY id LIMIT ?`,
		)
		.bind(after, new Date(now.getTime() - CLAIM_STALE_MS).toISOString(), PER_STEP)
		.all<VersionRow>();
	for (const row of rows) {
		try {
			const outcome = await recover(env, row, now);
			if (outcome === 'recovered') recovered++;
			if (outcome === 'gone') {
				gone++;
				logger.warn('[CaptionVersions] No transcript is stored for an on-device version', { videoId: row.video_id, language: row.language, versionId: row.id });
			}
		} catch (error) {
			failed++;
			const message = error instanceof Error ? error.message : String(error);
			firstError ??= `${row.video_id}: ${message}`;
			logger.warn('[CaptionVersions] A lost on-device transcript could not be queued again', { videoId: row.video_id, versionId: row.id, error: message });
		}
	}
	const result = { recovered, gone, ...(failed ? { failed } : {}) };
	if (rows.length === PER_STEP) return { done: false, params: { again, after: rows.at(-1)!.id, recovered, gone, failed, ...(firstError ? { error: firstError } : {}) }, result };
	// From the start again on the next try: what is done is not found again
	if (failed) return { retryError: `${failed} not queued again: ${firstError}`, params: { again, recovered }, result };
	if (!again) return { done: false, params: { again: true, recovered }, result, delaySeconds: SECOND_LOOK_SECONDS };
	await db.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES (?, 'done', ?) ON CONFLICT(key) DO NOTHING").bind(DONE, now.getTime()).run();
	return { done: true, result };
}
