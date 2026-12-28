/**
 * "From this video" in the tag field (docs/features/25-tag-suggestions.md): tags from the title,
 * description, transcript and translated captions. Word matching answers at once; the AI step is a
 * queued job (`video.suggest`, processor src/suggest-tags) asked about each text once, whose answer
 * the client picks up by sending the same request again. Off, over its allowance, failed or without
 * captions is a normal `done` with what matching found. Never starts a transcription.
 */
import { z } from 'zod';
import {
	captionCuesFromVtt, captionLanguageKey, captionVersionsPrefix, claimVideoSuggestJob, currentCaptionKeys, decideVideoTagSuggestions, getVideoSuggestJob, isQuranText, loadVideoCategories, mergeVideoTags, MessageType, publishedSubtitleTracks, readVideoText, recordVideoSuggestJob,
	storeVideoSuggestions, subtitleTrackKey, subtitleTrackSource, suggestFromTranscript, tenantCacheKey, VIDEO_SUGGEST_RETRY_MS, videoSuggestHash, videoSuggestSections,
	type CaptionCue, type CaptionDraft, type QuranIndex, type SearchDb, type VideoSuggestPayload, type VideoSuggestSection, type VideoTagSource, type VideoTagSuggestion,
} from '@al-ummah/shared-types';
import type { CaptionJobsEnv } from '../captions/jobs';
import { aiCategoryConfigured } from '../features';
import { logger } from '../logger';
import { readQuranMatcher } from '../quran/copy';
import { readTracks } from '../subtitles/tracks';
import { edgeCache, sha256Hex, takeFairUse } from '../translate/inline';
import { loadVideoRecord } from '../videoReadAccess';
import { STAFF_TAG_TRANSLATE_DAILY_ITEMS, TAG_TRANSLATE_DAILY_ITEMS } from './counterparts';
import { readChannelTags } from './suggest';

const localized = (max: number) => z.object({ ar: z.string().max(max).optional(), en: z.string().max(max).optional() });

/** Body of `POST …/tag-suggestions`. */
export const FromVideoBody = z.object({
	videoId: z.string().min(1).max(200).optional().describe('An existing video of this channel, draft or published. Its captions are read too, and its title and description where the request has none.'),
	title: localized(1000).optional(),
	description: localized(20_000).optional(),
	tags: z.array(z.string().max(200)).max(100).optional().describe('Tags already on the item: never suggested'),
});
export type FromVideoRequest = z.infer<typeof FromVideoBody>;

export interface FromVideoAnswer {
	status: 'done' | 'pending';
	suggestions: VideoTagSuggestion[];
}

type FromVideoEnv = Omit<CaptionJobsEnv, 'SEARCH_DB'> & {
	SEARCH_DB?: unknown;
	videos?: R2Bucket;
	subtitles?: R2Bucket;
	MEDIA_PRIVATE?: R2Bucket;
	queue?: { send(message: unknown): Promise<unknown> };
	MODERATION_QUEUE?: { send(message: unknown): Promise<unknown> };
};

/** Characters of speech read per language: hours of it, taken from the whole length of the video */
const SPEECH_CHARS = 60_000;
/** Languages read: the video's own and its translations */
const LANGUAGES = 4;
/** What was read is kept this long, so the client's repeated requests only look at the job */
const PREPARED_SECONDS = 90;
/** An AI answer takes this many of the person's daily tag translations */
const AI_ITEMS = 5;
/** Matches kept before the tags already on the item are left out */
const MATCHES = 60;

/** Speech only: what a creator accepted as Quran is a reference, and a line of its own breaks phrases */
function speechOf(cues: readonly CaptionCue[]): string {
	const lines = cues.map(({ segments }) => segments.map((segment) => (segment.type === 'speech' ? segment.text : '\n')).join(' '));
	const total = lines.reduce((n, line) => n + line.length + 1, 0);
	if (total <= SPEECH_CHARS) return lines.join(' ');
	// Every k-th stretch of lines, so the end of a long lesson counts as much as its start
	const block = 40;
	const every = Math.ceil(total / SPEECH_CHARS);
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i += block * every) kept.push(lines.slice(i, i + block).join(' '));
	return kept.join('\n').slice(0, SPEECH_CHARS);
}

/**
 * The captions in use, one text a language: the version viewers see with its corrections since, else the
 * newest one. A video no version was made for yet has the track viewers see when it is the creator's
 * own, else the draft, else that track.
 */
async function readSpeech(bucket: R2Bucket, videoId: string): Promise<Array<{ source: VideoTagSource; text: string }>> {
	const [current, tracks] = await Promise.all([currentCaptionKeys(bucket, videoId), readTracks(bucket, videoId)]);
	const published = publishedSubtitleTracks(tracks.filter((track) => !track.status || track.status === 'ready'));
	const languages = [...new Set([...current.keys(), ...published.map((t) => captionLanguageKey(t.language))])];
	const texts = await Promise.all(languages.map(async (language) => {
		const key = current.get(language);
		const track = published.find((t) => captionLanguageKey(t.language) === language);
		if (track && (!key || (!key.startsWith(captionVersionsPrefix(videoId)) && subtitleTrackSource(track) === 'creator'))) {
			const object = await bucket.get(subtitleTrackKey(videoId, track));
			return { source: track.machineTranslation ? 'translation' as const : 'transcript' as const, language, text: object ? speechOf(captionCuesFromVtt(await object.text())) : '' };
		}
		const draft = key ? await (await bucket.get(key))?.json<CaptionDraft>() : undefined;
		return { source: draft?.kind === 'translation' ? 'translation' as const : 'transcript' as const, language, text: draft ? speechOf(draft.cues) : '' };
	}));
	const rank = (item: { source: VideoTagSource; language: string }) => (item.source === 'transcript' ? 0 : 2) + (/^(?:ar|en)\b/.test(item.language) ? 0 : 1);
	// Tags are Arabic or English: a translation into another language says nothing new
	return texts.filter((item) => item.text.trim() && rank(item) < 3).sort((a, b) => rank(a) - rank(b)).slice(0, LANGUAGES);
}

interface Prepared {
	matched: VideoTagSuggestion[];
	/** What the AI step reads; empty when there is too little */
	sections: VideoSuggestSection[];
	id: string;
}

async function prepare(env: FromVideoEnv, channelId: string, request: FromVideoRequest, video: StoredVideo | null): Promise<Prepared> {
	const title = request.title ?? { ...video?.titleLocalized, ...(video?.titleLocalized?.ar || video?.titleLocalized?.en ? {} : { en: video?.title }) };
	const description = request.description ?? { ...video?.descriptionLocalized, ...(video?.descriptionLocalized?.ar || video?.descriptionLocalized?.en ? {} : { en: video?.description ?? undefined }) };
	const db = env.SEARCH_DB as SearchDb | undefined;
	const quiet = <T>(what: string, fallback: T) => (error: unknown): T => {
		logger.warn(`[Tags] Suggesting without ${what}`, { channelId, videoId: request.videoId, error });
		return fallback;
	};
	const [speech, index, channelTags, categories] = await Promise.all([
		request.videoId && env.subtitles ? readSpeech(env.subtitles, request.videoId).catch(quiet('the captions', [])) : [],
		readQuranMatcher(env.MEDIA_PRIVATE as never).catch(quiet('the Quran copy', null as QuranIndex | null)),
		db ? readChannelTags(db, channelId) : [],
		db ? loadVideoCategories(db) : [],
	]);
	const texts = [
		...[title.ar, title.en].map((text) => ({ source: 'title' as const, text })),
		...[description.ar, description.en].map((text) => ({ source: 'description' as const, text })),
		...speech,
	].flatMap(({ source, text }) => (text?.trim() ? [readVideoText(source, text, index)] : []));
	const matched = suggestFromTranscript(
		texts,
		{ channelTags: channelTags.map(({ tag }) => tag), categories: categories.filter((c) => c.active).map((c) => ({ en: c.labelEn, ar: c.labelAr })) },
		{ limit: MATCHES, isQuran: (phrase) => isQuranText(index, phrase) },
	);
	const sections = videoSuggestSections(texts);
	return { matched, sections, id: await videoSuggestHash(channelId, sections) };
}

interface StoredVideo {
	channelId?: string;
	isDeleted?: boolean;
	title?: string;
	titleLocalized?: { ar?: string; en?: string };
	description?: string | null;
	descriptionLocalized?: { ar?: string; en?: string };
}

/** The AI step's job: started once for a text, then read. Null: there is none to wait for or read. */
async function aiStep(env: FromVideoEnv, input: { channelId: string; videoId?: string | undefined; userId: string; staff: boolean }, { id, sections }: Prepared): Promise<{ status: 'done' | 'pending'; tags: VideoTagSuggestion[]; queued: boolean } | null> {
	const queue = env.MODERATION_QUEUE ?? env.queue;
	if (!env.SEARCH_DB || !queue || !sections.length) return null;
	const db = env.SEARCH_DB as SearchDb;
	const now = Date.now();
	const job = await getVideoSuggestJob(db, id);
	if (job?.status === 'done') return { status: 'done', tags: job.result, queued: false };
	if (job && now - job.updatedAt <= VIDEO_SUGGEST_RETRY_MS[job.status]) return { status: job.status === 'pending' ? 'pending' : 'done', tags: [], queued: false };
	if (!(await aiCategoryConfigured(env as never))) return null;
	if (!(await takeFairUse(env as never, `tags:${input.userId}`, AI_ITEMS, input.staff ? STAFF_TAG_TRANSLATE_DAILY_ITEMS : TAG_TRANSLATE_DAILY_ITEMS, new Date(now)))) return null;
	if (!(await claimVideoSuggestJob(db, { id, channelId: input.channelId, videoId: input.videoId, userId: input.userId }, now))) return { status: 'pending', tags: [], queued: false };
	const payload: VideoSuggestPayload = { id, field: 'tags', channelId: input.channelId, ...(input.videoId ? { videoId: input.videoId } : {}), sections };
	try {
		await queue.send({ id: crypto.randomUUID(), type: MessageType.VideoSuggest, payload, timestamp: now });
	} catch (error) {
		logger.error('[Tags] Could not queue the AI suggestions', { channelId: input.channelId, videoId: input.videoId, error });
		await recordVideoSuggestJob(db, id, { status: 'failed', error: 'not queued' }, now);
		return null;
	}
	return { status: 'pending', tags: [], queued: true };
}

/** A person saved the video's tags: what became of the suggested ones, for the admin and the importer. Never holds up the save. */
export async function recordKeptTags(env: { SEARCH_DB?: unknown }, videoId: string, tags: readonly string[], userId: string): Promise<void> {
	if (env.SEARCH_DB) await decideVideoTagSuggestions(env.SEARCH_DB as SearchDb, videoId, tags, userId);
}

/** Null: no such video in this channel. `queued`: this request started an AI job. */
export async function tagsFromVideo(
	env: FromVideoEnv, input: { channelId: string; userId: string; staff?: boolean }, request: FromVideoRequest,
): Promise<(FromVideoAnswer & { queued: boolean }) | null> {
	const { channelId, userId, staff = false } = input;
	const { videoId, tags = [] } = request;
	const video = videoId ? await loadVideoRecord<StoredVideo>(env, videoId) : null;
	if (videoId && (!video || video.isDeleted || video.channelId !== channelId)) return null;

	const cache = edgeCache();
	const key = cache && tenantCacheKey(`https://tags.cache.internal/from-video/${await sha256Hex(JSON.stringify([channelId, videoId, request.title, request.description]))}`);
	let prepared = cache && key ? await cache.match(key).then((hit) => hit?.json() as Promise<Prepared> | undefined).catch(() => undefined) : undefined;
	if (!prepared) {
		prepared = await prepare(env, channelId, request, video);
		if (cache && key) {
			await cache.put(key, new Response(JSON.stringify(prepared), { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${PREPARED_SECONDS}` } }))
				.catch((error: unknown) => logger.debug('[Tags] Cache write failed', { error }));
		}
		if (videoId && env.SEARCH_DB) await storeVideoSuggestions(env.SEARCH_DB as SearchDb, { videoId, source: 'vocabulary', tags: mergeVideoTags(prepared.matched, [], tags) });
	}
	let ai: Awaited<ReturnType<typeof aiStep>> = null;
	try {
		ai = await aiStep(env, { channelId, videoId, userId, staff }, prepared);
	} catch (error) {
		logger.warn('[Tags] Suggesting without the AI step', { channelId, videoId, error });
	}
	return { status: ai?.status ?? 'done', suggestions: mergeVideoTags(prepared.matched, ai?.tags ?? [], tags), queued: ai?.queued ?? false };
}
