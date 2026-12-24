/**
 * The kids check in the videos API (shared-types kids-check.ts, search/kids-checks.ts; the check itself runs in
 * the processor): the cron that sends due checks, and what a creator sees and may ask for in Studio.
 */
import {
	creatorKidsReasons,
	isKidsCategory,
	kidsCategories,
	missedKidsVideos,
	openUnreadKidsCheck,
	r2Version,
	syncSearchDocument,
	isMadeForKids,
	kidsReasonText,
	parseKidsReasons,
	sendDueKidsChecks,
	type ContentFlagFields,
	type CreatorKidsCheck,
	type KidsCheckRow,
	type SearchDb,
} from '@al-ummah/shared-types';
import type { CaptionJobsEnv } from './captions/jobs';
import { closeKidsCheckItem } from './kidsCheckItem';
import { sweepKidsTranscripts } from './kidsTranscripts';
import { logger } from './logger';

type Producer = { send(message: unknown): Promise<unknown>; sendBatch?(messages: Array<{ body: unknown }>): Promise<unknown> };

const PAGE = 100;
/** Per run: a category of thousands is sent over a few minutes. */
const MAX_PAGES = 5;

/** Videos the index missed that are read again per run; the rest wait for the next minute. */
const MISSED_PER_RUN = 25;

/**
 * Opens the check of videos for kids that a Worker from before the kids check indexed (during a deploy): each is read
 * and indexed again. Two indexed reads when there are none.
 */
export async function openMissedKidsChecks(env: { SEARCH_DB?: SearchDb; videos?: Pick<R2Bucket, 'get'> }): Promise<number> {
	const db = env.SEARCH_DB;
	if (!db || !env.videos) return 0;
	const ids = await missedKidsVideos(db, kidsCategories(), MISSED_PER_RUN);
	for (const id of ids) {
		try {
			const object = await env.videos.get(id);
			const result = await syncSearchDocument(db, 'video', id, object ? JSON.parse(await object.text()) : null, { version: r2Version(object as never) ?? Date.now(), onFailedKidsCheckClosed: () => closeKidsCheckItem(env, id) });
			if (result === 'stale') await openUnreadKidsCheck(db, id);
		} catch (error) {
			logger.warn('[KidsCheck] Missed video not indexed again; the check reads it itself', { videoId: id, error: error instanceof Error ? error.message : String(error) });
			await openUnreadKidsCheck(db, id);
		}
	}
	if (ids.length) logger.info('[KidsCheck] Missed videos opened', { videos: ids.length });
	return ids.length;
}

/** Sends every check that is due, in pages, with those whose transcript is ready. A few indexed reads when there is none. */
export async function sendKidsChecks(env: Omit<CaptionJobsEnv, 'SEARCH_DB'> & { SEARCH_DB?: SearchDb; MODERATION_QUEUE?: Producer; videos?: Pick<R2Bucket, 'get'> }): Promise<number> {
	if (!env.SEARCH_DB || !env.MODERATION_QUEUE) return 0;
	// First, so they are sent in the same run; a failure here must not stop the checks that are already due
	const failed = (error: unknown) => ({ error });
	const before = [await openMissedKidsChecks(env).then(() => null, failed), await sweepKidsTranscripts(env as CaptionJobsEnv).then(() => null, failed)];
	let sent = 0;
	for (let page = 0; page < MAX_PAGES; page++) {
		const count = await sendDueKidsChecks(env.SEARCH_DB, env.MODERATION_QUEUE, { limit: PAGE });
		sent += count;
		if (count < PAGE) break;
	}
	if (sent) logger.info('[KidsCheck] Checks sent', { sent });
	const problem = before.find((p) => p);
	if (problem) throw problem.error;
	return sent;
}

export function creatorKidsCheck(video: ContentFlagFields, row: KidsCheckRow | null): CreatorKidsCheck {
	const kidsCategory = isKidsCategory(video.category);
	const none: CreatorKidsCheck = { state: 'none', kidsCategory, reasons: [], canAskAgain: false, asked: false };
	if (!row || Number(row.active) !== 1 || !isMadeForKids(video)) return none;
	if (row.state === 'suitable') return { ...none, state: 'shown' };
	if (row.state !== 'not_suitable') return { ...none, state: row.state === 'waiting' ? 'checking' : 'with_person' };
	const asked = row.asked_at !== null && Number(row.needs_decision) === 1;
	const reasons = parseKidsReasons(row.reasons_json);
	return {
		...none,
		state: 'not_shown',
		reasons: creatorKidsReasons(reasons).map((r) => ({
			code: r.code,
			text: kidsReasonText(r.code),
			...(r.quote ? { quote: r.quote } : {}),
			...(typeof r.atMs === 'number' ? { at: Math.floor(r.atMs / 1000) } : {}),
		})),
		// Nobody can find an age-restricted video suitable for kids
		canAskAgain: row.asked_at === null && !reasons.some((r) => r.code === 'age_restricted'),
		asked,
	};
}
