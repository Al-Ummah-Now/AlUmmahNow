import {
	captionDraftsPrefix, captionCuesFromVtt, captionTitleExcerpt, cleanTitleExcerpt, INLINE_TRANSLATE_MODELS,
	findSubtitleTrack, parseCaptionTitleReviewPair, parseTitleSuggestion, subtitleTrackKey, TITLE_EXCERPT_MAX, titleExcerptIssue,
	type CaptionCue, type CaptionTitleReviewPair, type SubtitleTrack, type TitleSuggestion,
} from '@al-ummah/shared-types';
import { listDrafts } from '../captions/drafts';
import { readTracks } from '../subtitles/tracks';
import R2Repository from '../r2Repo';
import { logger } from '../logger';
import { readCaptionSettings } from '../captions/jobs';
import { cacheKey, cached, callProcessor, inlineBudgetOf, edgeCache, remember, takeFairUse, TranslateHttpError, type InlineTranslateEnv } from './inline';

export const TITLE_REQUEST_BYTES = 20_000;

const titleCacheKey = (scope: string, text: string) => cacheKey('auto', 'ar-en', 'workers-ai', 'caption-title-v1', scope, text);

async function readCachedTitle(key: string): Promise<TitleSuggestion | null> {
	const [hit] = await cached([key]);
	try {
		return hit ? parseTitleSuggestion(JSON.parse(hit.text)) : null;
	} catch {
		return null;
	}
}

type SavedSuggestion = { suggestion: CaptionTitleReviewPair } | { dismissed: true };
const reviewKey = (videoId: string) => `${videoId}/title-suggestion.json`;

/** Both the Studio list and editor read this record. Older Studio suggestions may still be in the edge cache. */
export async function readVideoTitleSuggestion(bucket: R2Bucket, videoId: string, legacyScope: () => Promise<string | null>): Promise<SavedSuggestion | null> {
	const repository = new R2Repository<SavedSuggestion>(bucket);
	const stored = await repository.getObject(reviewKey(videoId));
	if (stored || !edgeCache()) return stored;
	const scope = await legacyScope();
	if (!scope) return null;
	const text = cleanTitleExcerpt((await titleCaptionSource(bucket, videoId)).excerpt);
	if (!text) return null;
	const suggestion = await readCachedTitle(await titleCacheKey(scope, text));
	return suggestion ? saveVideoTitleSuggestion(bucket, videoId, suggestion) : null;
}

export async function readCaptionTitleReviewPair(bucket: R2Bucket, videoId: string, legacyScope: () => Promise<string | null>): Promise<CaptionTitleReviewPair | null> {
	const saved = await readVideoTitleSuggestion(bucket, videoId, legacyScope);
	return saved && 'suggestion' in saved ? parseCaptionTitleReviewPair(saved.suggestion) : null;
}

/** A late generation or cache hit cannot overwrite a dismissal or another answer. */
export async function saveVideoTitleSuggestion(bucket: R2Bucket, videoId: string, suggestion: TitleSuggestion): Promise<SavedSuggestion> {
	const repository = new R2Repository<SavedSuggestion>(bucket);
	const key = reviewKey(videoId);
	const record = { suggestion };
	if (await repository.createObject(key, record)) return record;
	return (await repository.getObject(key)) ?? record;
}

export async function dismissVideoTitleSuggestion(bucket: R2Bucket, videoId: string): Promise<void> {
	await bucket.put(reviewKey(videoId), JSON.stringify({ dismissed: true }), { httpMetadata: { contentType: 'application/json' } });
}

export async function suggestCaptionTitle(
	env: InlineTranslateEnv, scope: string, excerpt: unknown, { now = new Date(), hasCaptions = false } = {},
): Promise<TitleSuggestion> {
	const rejectInput = (reason: string, status: number, code: string): never => {
		logger.warn('[Translate] Caption title input rejected', {
			reason, srcLen: typeof excerpt === 'string' ? excerpt.length : 0, outLen: 0, model: INLINE_TRANSLATE_MODELS.primary, attempt: 0,
		});
		throw new TranslateHttpError(status, code);
	};
	if (typeof excerpt !== 'string') return rejectInput('invalid_excerpt', 400, 'invalid_excerpt');
	if (excerpt.length > TITLE_EXCERPT_MAX) return rejectInput('too_long', 400, 'invalid_excerpt');
	const text = cleanTitleExcerpt(excerpt);
	const issue = titleExcerptIssue(text);
	if (issue) return rejectInput(issue, 409, hasCaptions || excerpt.trim() ? 'captions_no_speech' : 'captions_unavailable');
	const settings = await readCaptionSettings(env);
	if (!settings.inline.enabled) throw new TranslateHttpError(503, 'translation_paused');
	const key = await titleCacheKey(scope, text);
	const hit = await readCachedTitle(key);
	if (hit) return hit;
	// Count each uncached attempt, including failed model calls, against fair use.
	if (!(await takeFairUse(env, scope, 1, settings.inline.dailyItems, now))) throw new TranslateHttpError(429, 'daily_limit');
	const result = await callProcessor(env, {
		from: 'und', to: 'en', field: 'title', provider: 'workers-ai',
		items: [{ id: 'ar', text }, { id: 'en', text: '' }],
		mode: 'title_suggestion', ...inlineBudgetOf(settings),
	});
	const pair = parseTitleSuggestion(Object.fromEntries(result.items.map(({ id, text }) => [id, text])));
	if (!pair) {
		logger.warn('[Translate] Caption title response rejected', {
			reason: 'invalid_processor_response', srcLen: text.length, outLen: result.items.reduce((n, { text }) => n + text.length, 0),
			model: INLINE_TRANSLATE_MODELS.primary, attempt: 0,
		});
		throw new TranslateHttpError(502, 'suggestion_failed');
	}
	await remember(key, { text: JSON.stringify(pair) });
	return pair;
}

const languageRank = (language: string) => ({ ar: 0, en: 1 })[language.toLowerCase().split('-')[0] as 'ar' | 'en'] ?? 2;
const speechExcerpt = (cues: CaptionCue[]) => captionTitleExcerpt(cues.map(({ startMs, segments }) => ({
	startMs,
	text: segments.flatMap((segment) => segment.type === 'speech' ? [segment.text] : []).join(' '),
})));

export async function hasTitleCaptions(bucket: Pick<R2Bucket, 'get' | 'list'>, videoId: string): Promise<boolean> {
	const [tracks, drafts] = await Promise.all([
		readTracks(bucket, videoId),
		bucket.list({ prefix: captionDraftsPrefix(videoId), delimiter: '/', limit: 20 }),
	]);
	return tracks.some((track) => !track.status || track.status === 'ready') || drafts.objects.some(({ key }) => key.endsWith('.json'));
}

export async function titleCaptionSource(bucket: Pick<R2Bucket, 'get' | 'list'>, videoId: string): Promise<{ excerpt: string; hasCaptions: boolean }> {
	const [drafts, tracks] = await Promise.all([listDrafts(bucket, videoId), readTracks(bucket, videoId)]);
	const published = tracks.filter((track) => !track.status || track.status === 'ready');
	const languages = [...new Set([...drafts.map((d) => d.language), ...published.map((t) => t.language)])]
		.sort((a, b) => languageRank(a) - languageRank(b));
	let shortExcerpt = '';
	for (const language of languages) {
		// The creator's own words, then the draft (it has their corrections), then the published machine track
		const draft = drafts.find((d) => d.language === language);
		const trackExcerpt = async (track: SubtitleTrack | undefined) => {
			const object = track ? await bucket.get(subtitleTrackKey(videoId, track)) : null;
			return object ? speechExcerpt(captionCuesFromVtt(await object.text())) : '';
		};
		for (const read of [
			() => trackExcerpt(findSubtitleTrack(published, language, 'creator')),
			async () => (draft ? speechExcerpt(draft.cues) : ''),
			() => trackExcerpt(findSubtitleTrack(published, language, 'machine')),
		]) {
			const excerpt = await read();
			if (!titleExcerptIssue(excerpt)) return { excerpt, hasCaptions: true };
			shortExcerpt ||= excerpt;
		}
	}
	return { excerpt: shortExcerpt, hasCaptions: languages.length > 0 };
}
