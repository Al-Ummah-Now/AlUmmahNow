/**
 * The day an unfinished upload must be finished by (docs/media-delivery/SLOW-UPLOADS.md): what the apps, the website and
 * the admin show. Only while automatic deletion is on; without it nothing is removed, so no day is named.
 */
import { logger } from '../logger';
import { isUploadClosed } from '../media/source-changed';
import { lastDayOf, WARN_BEFORE_MS, wasTold } from './keep';
import { readProgress } from './progress';
import { isUploadFlowRecord, lastActivityAt, liveSinceOf, readItem, readReaperConfig, type ReaperEnv, type RecordView } from './reaper';

type FinishByEnv = Pick<ReaperEnv, 'global_settings' | 'SEARCH_DB'>;

const UNFINISHED = new Set(['initiated', 'uploading', 'failed']);
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** The day of an upload that is opened now. Never throws: without an answer no day is named. */
export async function finishByOfOpened(env: FinishByEnv, now = Date.now()): Promise<{ finishBy?: string }> {
	const config = await readReaperConfig(env);
	return config.mode === 'live' ? { finishBy: dayOf(lastDayOf({ last: now, liveSince: liveSinceOf(config) })) } : {};
}

/** The day of an upload as it is. Never throws. */
export async function finishByOf(env: FinishByEnv, videoId: string, record: RecordView & { isDeleted?: boolean }, now = Date.now()): Promise<{ finishBy?: string }> {
	if (!UNFINISHED.has(record.uploadStatus ?? '') || record.abandoned || record.isDeleted || isUploadClosed(record) || !isUploadFlowRecord(record)) return {};
	try {
		const config = await readReaperConfig(env);
		if (config.mode !== 'live') return {};
		const [progress, item] = await Promise.all([readProgress(env, videoId), readItem(env, videoId)]);
		if (item?.status === 'kept') return {};
		const last = Math.max(lastActivityAt(record), Date.parse(progress?.last_byte_at ?? '') || 0);
		const clock = { last, liveSince: liveSinceOf(config), warnedAt: Date.parse(item?.warnedAt ?? '') || null };
		const day = lastDayOf(clock);
		if (wasTold(clock) || dayOf(day) >= dayOf(now)) return { finishBy: dayOf(day) };
		// The day is over: with bytes here its creator is told first and has 2 days; without any it can go at once
		return progress?.stored ? { finishBy: dayOf(now + WARN_BEFORE_MS) } : {};
	} catch (error) {
		logger.warn('[Uploads] Could not tell until when an upload is kept', { videoId, error: error instanceof Error ? error.message : String(error) });
		return {};
	}
}
