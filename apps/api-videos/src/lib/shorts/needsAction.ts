/**
 * Errors page items for Shorts jobs (CLAUDE.md "Errors and needs-action items"): a suggestion run or a
 * Short export that gave up is flagged with a Retry (admin-api lib/errors-actions.ts allowlists the
 * paths), and resolved when a later round succeeds. One item per job (stable key).
 *
 * Reasons that are not the platform's to fix are not flagged: a run cancelled by an admin, a run that
 * found no transcript (the creator adds subtitles), an export cancelled or refused for the creator's
 * own limit. They still show on the Shorts jobs page with their reason.
 */
import {
	SHORTS_EXTRACT_RETRY_PATH,
	SHORTS_RUN_RETRY_PATH,
	reportNeedsAction,
	resolveNeedsAction,
	shortExtractNeedsActionKey,
	shortSuggestRunNeedsActionKey,
	type ErrorReporterEnv,
	type ExecutionContextLike,
} from '@al-ummah/shared-types';

/** Run reasons an admin cannot fix with Retry (the creator acts, or an admin chose it). */
const RUN_NOT_FLAGGED = new Set(['cancelled', 'no_transcript', 'video_gone']);
/** Export reasons that are the creator's own limits or choices, not a failure to look at. */
const EXTRACT_NOT_FLAGGED = new Set(['draft_limit_reached', 'upgrade_required', 'too_many_running', 'cancelled']);

export const shouldFlagRun = (error: string | null | undefined) => !!error && !RUN_NOT_FLAGGED.has(error);
export const shouldFlagExtract = (error: string | null | undefined) => !!error && !EXTRACT_NOT_FLAGGED.has(error);

export function flagShortSuggestRunFailed(
	env: unknown,
	ctx: ExecutionContextLike | undefined,
	run: { id: string; videoId: string; channelId: string; error: string; round?: number; attempt?: number },
): void {
	if (!shouldFlagRun(run.error)) return;
	reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
		key: shortSuggestRunNeedsActionKey(run.id),
		source: run.error === 'ai_failed' || run.error === 'budget_exhausted' ? 'ai' : 'queue',
		title: 'Short suggestions failed',
		message: run.error,
		itemType: 'video',
		itemId: run.videoId,
		itemUrl: `/operations/shorts-jobs/runs/${encodeURIComponent(run.id)}`,
		retry: { kind: 'service', service: 'api-videos', path: SHORTS_RUN_RETRY_PATH, body: { runId: run.id } },
		retryLabel: 'Run again',
		extra: { runId: run.id, channelId: run.channelId, reason: run.error, round: run.round ?? 1, attempt: run.attempt ?? 0 },
	});
}

export function resolveShortSuggestRun(env: unknown, ctx: ExecutionContextLike | undefined, runId: string): void {
	resolveNeedsAction(env as ErrorReporterEnv, ctx, shortSuggestRunNeedsActionKey(runId));
}

export function flagShortExtractFailed(
	env: unknown,
	ctx: ExecutionContextLike | undefined,
	row: { id: string; sourceVideoId: string; channelId: string; error: string; attempts?: number },
): void {
	if (!shouldFlagExtract(row.error)) return;
	reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
		key: shortExtractNeedsActionKey(row.id),
		source: 'processing',
		title: 'Short export failed',
		message: row.error,
		itemType: 'video',
		itemId: row.sourceVideoId,
		itemUrl: `/operations/shorts-jobs/extracts/${encodeURIComponent(row.id)}`,
		retry: { kind: 'service', service: 'api-videos', path: SHORTS_EXTRACT_RETRY_PATH, body: { extractId: row.id } },
		retryLabel: 'Export again',
		extra: { extractId: row.id, channelId: row.channelId, reason: row.error, attempts: row.attempts ?? 1 },
	});
}

/** The export is ready: its item and the media worker's render item (`studio-export:<id>`) are resolved. */
export function resolveShortExtract(env: unknown, ctx: ExecutionContextLike | undefined, extractId: string): void {
	resolveNeedsAction(env as ErrorReporterEnv, ctx, [shortExtractNeedsActionKey(extractId), `studio-export:${extractId}`]);
}
