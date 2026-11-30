import { captionDraftsPrefix, captionCuesFromVtt, captionTitleExcerpt, parseTitleSuggestion, TITLE_EXCERPT_MAX, type CaptionCue, type TitleSuggestion } from '@al-ummah/shared-types';
import { listDrafts, readTracks } from '../captions/drafts';
import { readCaptionSettings } from '../captions/jobs';
import { cacheKey, cached, callProcessor, dailyInlineBudgetUsd, remember, takeFairUse, TranslateHttpError, type InlineTranslateEnv } from './inline';

export const TITLE_REQUEST_BYTES = 20_000;

const cleanExcerpt = (text: string) => text.replace(/\{[^{}]*\}|⟦[^⟧]*⟧/g, ' ').replace(/[\p{Cc}\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim();

export async function suggestCaptionTitle(env: InlineTranslateEnv, scope: string, excerpt: unknown, now = new Date()): Promise<TitleSuggestion> {
	if (typeof excerpt !== 'string' || excerpt.length > TITLE_EXCERPT_MAX) throw new TranslateHttpError(400, 'invalid_excerpt');
	const text = cleanExcerpt(excerpt);
	if (!text) throw new TranslateHttpError(409, 'captions_unavailable');
	const settings = await readCaptionSettings(env);
	if (!settings.inline.enabled) throw new TranslateHttpError(503, 'translation_paused');
	const key = await cacheKey('auto', 'ar-en', 'workers-ai', 'caption-title-v1', scope, text);
	const [hit] = await cached([key]);
	if (hit) {
		const pair = parseTitleSuggestion(JSON.parse(hit.text));
		if (pair) return pair;
	}
	// Count each uncached attempt, including failed model calls, against fair use.
	if (!(await takeFairUse(env, scope, 1, settings.inline.dailyItems, now))) throw new TranslateHttpError(429, 'daily_limit');
	const result = await callProcessor(env, {
		from: 'und', to: 'en', field: 'title', provider: 'workers-ai',
		items: [{ id: 'ar', text }, { id: 'en', text: '' }],
		mode: 'title_suggestion', dailyBudgetUsd: dailyInlineBudgetUsd(settings),
	});
	const pair = parseTitleSuggestion(Object.fromEntries(result.items.map(({ id, text }) => [id, text])));
	if (!pair) throw new TranslateHttpError(502, 'suggestion_failed');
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

export async function titleCaptionSource(bucket: Pick<R2Bucket, 'get' | 'list'>, videoId: string): Promise<string> {
	const [drafts, tracks] = await Promise.all([listDrafts(bucket, videoId), readTracks(bucket, videoId)]);
	const published = tracks.filter((track) => !track.status || track.status === 'ready');
	const languages = [...new Set([...drafts.map((d) => d.language), ...published.map((t) => t.language)])]
		.sort((a, b) => languageRank(a) - languageRank(b));
	for (const language of languages) {
		const draft = drafts.find((d) => d.language === language);
		const speech = draft ? speechExcerpt(draft.cues) : '';
		if (speech) return speech;
		if (!published.some((t) => t.language === language)) continue;
		const object = await bucket.get(`${videoId}/${language}.vtt`);
		const excerpt = object ? speechExcerpt(captionCuesFromVtt(await object.text())) : '';
		if (excerpt) return excerpt;
	}
	return '';
}
