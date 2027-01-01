/**
 * `adsAllowed` of one video (wiki AUN-ADS §2; docs/features/ads.md): what its record says, whether an admin turned ads off for it
 * or its channel, and whether a report about it is open. The two reads happen only for a video that may otherwise have
 * an ad, and only while the switch is on. Anything that can't be read means no ads, and never fails the video.
 */
import { adsAllowed, featureGate, isShort, type AdVideoFields, type SwitchesEnv } from '@al-ummah/shared-types';
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from '../edge-cache';
import { getSecret } from '../env-helpers';
import { logger } from '../logger';
import type { ReportStatusEnv } from '../channelReportStatus';

/** The page waits for this, so not for long */
const REPORT_TIMEOUT_MS = 1500;
/** A new report takes the ads off a video within about this time */
export const REPORT_CACHE_SECONDS = 60;

export type AdVideoEnv = SwitchesEnv & ReportStatusEnv & { SEARCH_DB?: D1Database };
type Waits = ((promise: Promise<unknown>) => void) | null;

async function excluded(db: D1Database, videoId: string, channelId: string): Promise<boolean> {
	const row = await db
		.prepare(`SELECT 1 AS x FROM ad_exclusions WHERE (entity_type = 'video' AND entity_id = ?) OR (entity_type = 'channel' AND entity_id = ?) LIMIT 1`)
		.bind(videoId, channelId)
		.first();
	return !!row;
}

/** Whether a report about the video waits for a decision (admin-api, GET /internal/video-reports/:id). Null: it can't say. */
export async function videoReportOpen(env: ReportStatusEnv, videoId: string, fetchImpl: typeof fetch = fetch): Promise<boolean | null> {
	const base = (env.ADMIN_API_URL ?? '').replace(/\/$/, '');
	if (!base) return null;
	const res = await fetchImpl(`${base}/internal/video-reports/${encodeURIComponent(videoId)}`, {
		headers: { 'X-API-Key': (await getSecret(env.INTERNAL_API_KEY, 'INTERNAL_API_KEY')).trim() },
		signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
	});
	const open = res.ok ? ((await res.json()) as { result?: { open?: unknown } }).result?.open : null;
	if (typeof open === 'boolean') return open;
	logger.warn('[Ads] Open reports not read; the video has no ads', { videoId, status: res.status });
	return null;
}

async function reportOpen(env: ReportStatusEnv, videoId: string, requestUrl: string, waitUntil: Waits, fetchImpl?: typeof fetch): Promise<boolean | null> {
	const key = edgeCacheUrl(requestUrl, `ads-report/${encodeURIComponent(videoId)}`);
	const kept = await readEdgeCache<{ open: boolean }>(key);
	if (typeof kept?.open === 'boolean') return kept.open;
	const open = await videoReportOpen(env, videoId, fetchImpl);
	if (open !== null) writeEdgeCache(key, { open }, REPORT_CACHE_SECONDS, waitUntil);
	return open;
}

export async function videoAdsAllowed(
	env: AdVideoEnv,
	video: AdVideoFields & { id: string; channelId?: string },
	opts: { requestUrl: string; waitUntil?: Waits; fetchImpl?: typeof fetch },
): Promise<boolean> {
	try {
		// Whether a video is a Short follows from its length and shape, not from a stored flag alone
		const fields = { ...video, isShort: isShort(video as never) };
		const db = env.SEARCH_DB;
		if (!db || !adsAllowed(fields, { excluded: false, underReview: false }) || !(await featureGate(env, 'ads')).on) return false;
		const [off, underReview] = await Promise.all([excluded(db, video.id, video.channelId ?? ''), reportOpen(env, video.id, opts.requestUrl, opts.waitUntil ?? null, opts.fetchImpl)]);
		return adsAllowed(fields, { excluded: off, underReview });
	} catch (error) {
		logger.warn('[Ads] adsAllowed not computed; no ads', { videoId: video.id, error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}
