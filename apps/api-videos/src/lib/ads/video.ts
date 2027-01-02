/**
 * `adsAllowed` of one video (wiki AUN-ADS §2; docs/features/ads.md): what its record says, whether an admin turned ads off for it
 * or its channel, and whether a report about it is open. That one read happens only for a video that may otherwise have
 * an ad, and only while the switch is on. Anything that can't be read means no ads, and never fails the video.
 */
import { OPEN_REPORTS_MAX_AGE_MS, adsAllowed, featureGate, isShort, lastOpenReportsRun, needsFormatData, type AdVideoFields, type SwitchesEnv } from '@al-ummah/shared-types';
import { logger } from '../logger';

export type AdVideoEnv = SwitchesEnv & { SEARCH_DB?: D1Database };

/**
 * Turned off by an admin for the video or its channel, and a report that waits for a decision: one read by four primary
 * keys. With no recent run of the copy of open reports, nobody knows whether there is one: as if there were.
 */
async function marks(db: D1Database, videoId: string, channelId: string): Promise<{ excluded: boolean; underReview: boolean }> {
	const row = await db
		.prepare(
			`SELECT EXISTS (SELECT 1 FROM ad_exclusions WHERE (entity_type = 'video' AND entity_id = ?1) OR (entity_type = 'channel' AND entity_id = ?2)) AS excluded,
			        EXISTS (SELECT 1 FROM open_report_videos WHERE video_id = ?1) AS reported,
			        (SELECT last_run_at FROM open_report_sync WHERE id = 1) AS lastRunAt`,
		)
		.bind(videoId, channelId)
		.first<{ excluded: number; reported: number; lastRunAt: number | null }>();
	if (!row) throw new Error('no answer');
	return { excluded: row.excluded !== 0, underReview: row.reported !== 0 || Date.now() - (row.lastRunAt ?? 0) > OPEN_REPORTS_MAX_AGE_MS };
}

export async function videoAdsAllowed(
	env: AdVideoEnv,
	video: AdVideoFields & { id: string; channelId?: string },
): Promise<boolean> {
	try {
		// One that can't be told from a Short yet: none until its length and shape are known
		if (needsFormatData(video as never)) return false;
		// Whether a video is a Short follows from its length and shape, not from a stored flag alone
		const fields = { ...video, isShort: isShort(video as never) };
		const db = env.SEARCH_DB;
		if (!db || !adsAllowed(fields, { excluded: false, underReview: false }) || !(await featureGate(env, 'ads')).on) return false;
		return adsAllowed(fields, await marks(db, video.id, video.channelId ?? ''));
	} catch (error) {
		logger.warn('[Ads] adsAllowed not computed; no ads', { videoId: video.id, error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}

/**
 * Hourly: why the copy of open reports can't be believed, for the Errors page; null when it can. Until the first run
 * only while ads are on: a new environment has none yet.
 */
export async function openReportsStopped(env: AdVideoEnv, now: number = Date.now()): Promise<string | null> {
	const last = env.SEARCH_DB ? await lastOpenReportsRun(env.SEARCH_DB as never) : null;
	if (last !== null) return now - last > OPEN_REPORTS_MAX_AGE_MS ? `No run since ${new Date(last).toISOString()}; no video has ads beside it` : null;
	if (!(await featureGate(env, 'ads')).on) return null;
	return env.SEARCH_DB ? 'Ads are on and no run was ever complete; no video has ads beside it' : 'SEARCH_DB is not bound; no video has ads beside it';
}
