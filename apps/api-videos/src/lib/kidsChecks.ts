/**
 * The kids check in the videos API (shared-types kids-check.ts, search/kids-checks.ts; the check itself runs in
 * the processor): the cron that sends due checks, and what a creator sees and may ask for in Studio.
 */
import {
	creatorKidsReasons,
	isKidsCategory,
	isMadeForKids,
	kidsReasonText,
	parseKidsReasons,
	sendDueKidsChecks,
	type ContentFlagFields,
	type CreatorKidsCheck,
	type KidsCheckRow,
	type SearchDb,
} from '@al-ummah/shared-types';
import { logger } from './logger';

type Producer = { send(message: unknown): Promise<unknown>; sendBatch?(messages: Array<{ body: unknown }>): Promise<unknown> };

const PAGE = 100;
/** Per run: a category of thousands is sent over a few minutes. */
const MAX_PAGES = 5;

/** Sends every check that is due, in pages. One indexed read when there is none. */
export async function sendKidsChecks(env: { SEARCH_DB?: SearchDb; MODERATION_QUEUE?: Producer }): Promise<number> {
	if (!env.SEARCH_DB || !env.MODERATION_QUEUE) return 0;
	let sent = 0;
	for (let page = 0; page < MAX_PAGES; page++) {
		const count = await sendDueKidsChecks(env.SEARCH_DB, env.MODERATION_QUEUE, { limit: PAGE });
		sent += count;
		if (count < PAGE) break;
	}
	if (sent) logger.info('[KidsCheck] Checks sent', { sent });
	return sent;
}

export function creatorKidsCheck(video: ContentFlagFields, row: KidsCheckRow | null): CreatorKidsCheck {
	const kidsCategory = isKidsCategory(video.category);
	const none: CreatorKidsCheck = { state: 'none', kidsCategory, reasons: [], canAskAgain: false, asked: false };
	if (!row || Number(row.active) !== 1 || !isMadeForKids(video)) return none;
	if (row.state === 'suitable') return { ...none, state: 'shown' };
	if (row.state !== 'not_suitable') return { ...none, state: 'checking' };
	const asked = row.asked_at !== null && Number(row.needs_decision) === 1;
	return {
		...none,
		state: 'not_shown',
		reasons: creatorKidsReasons(parseKidsReasons(row.reasons_json)).map((r) => ({
			code: r.code,
			text: kidsReasonText(r.code),
			...(r.quote ? { quote: r.quote } : {}),
			...(typeof r.atMs === 'number' ? { at: Math.floor(r.atMs / 1000) } : {}),
		})),
		canAskAgain: row.asked_at === null,
		asked,
	};
}
