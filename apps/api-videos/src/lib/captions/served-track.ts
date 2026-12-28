/**
 * A language's published caption track as a player gets it, WebVTT (AUN-CAPTIONS): a Quran track is filled from our Quran
 * Foundation copy, a translated one from the channel's edition, both as it is served and never stored.
 * The caller has decided that this person may read the video.
 */
import { captionMarkerRanges, featureGate, type QuranTranslationEdition } from '@al-ummah/shared-types';
import type { AppContext } from '../../base';
import { editionFor } from '../quran/translations';
import { readPublishedTrack } from '../subtitles/tracks';
import { fillServedTrack } from './drafts';

export interface ServedTrack {
	vtt: string;
	/** Set when Quran text was filled in: the edition of its translation, if it has one */
	quran: { edition: QuranTranslationEdition | null } | null;
}

export async function servedTrackVtt(env: AppContext['env'], videoId: string, channelId: string | null | undefined, language: string): Promise<ServedTrack | null> {
	const track = (await readPublishedTrack(env.subtitles, videoId, language))?.file;
	if (!track) return null;
	const raw: string = await track.text();
	if (track.customMetadata?.quran !== '1') return { vtt: raw, quran: null };
	const on = (await featureGate(env, 'quranText')).on;
	const translated = on && track.customMetadata?.qtr === '1';
	const edition = translated ? await editionFor(env as never, channelId ?? null, language) : null;
	const translation = translated && captionMarkerRanges(raw).translation.length ? { env: env as never, edition } : undefined;
	return { vtt: await fillServedTrack(raw, language, env.MEDIA_PRIVATE, translation, on), quran: on ? { edition } : null };
}
