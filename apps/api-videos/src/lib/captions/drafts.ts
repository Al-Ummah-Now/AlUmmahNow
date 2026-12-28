/**
 * Captions as the channel works on them, one per language: what clients from before caption versions
 * call a draft (versions.ts has the versions), and the readers that need the channel's own text. Also
 * filling a served track's Quran markers.
 */
import {
	currentCaptionKeys,
	fillCaptionQuranMarkers,
	parseQuranRange,
	publishedSubtitleTrack,
	quranCueText,
	quranTranslationCueText,
	readCurrentCaptions,
	subtitleTrackSource,
	type CaptionDraft,
	type QuranTranslationEdition,
	type SubtitleTrack,
} from '@al-ummah/shared-types';
import type { VersionRow } from './versions';
import { readQuranCurrent, readQuranPassage } from '../quran/copy';
import { spanTranslation, type QfTranslationEnv } from '../quran/translations';

type Bucket = any;

export interface CaptionDraftSummary {
	language: string;
	version: number;
	kind: CaptionDraft['kind'];
	origin: CaptionDraft['origin'];
	edited: boolean;
	cues: number;
	pendingQuran: number;
	linesNeedingReview: number;
	updatedAt: string;
	/** A machine translation: the language it was made from */
	sourceLanguage?: string;
	publishedVersion?: number;
	publishedAt?: string;
	/** Whether what viewers see in the language is machine captions */
	track: 'none' | 'machine';
	/** Whether what viewers see in the language is a file the creator uploaded */
	creatorTrack: boolean;
}

/** Origins as clients from before versions know them; an uploaded file is words the channel sent. */
const ORIGINS: Record<VersionRow['kind'], CaptionDraft['origin']> = { transcribe: 'transcription', translate: 'translation', review: 'review_transcript', device: 'on_device', upload: 'on_device', import: 'on_device' };

/** A version as the by-language draft endpoints answer it. */
export function summariseVersion(row: VersionRow, tracks: readonly SubtitleTrack[]): CaptionDraftSummary {
	const live = publishedSubtitleTrack(tracks, row.language);
	const source = live && subtitleTrackSource(live);
	return {
		language: row.language,
		version: Number(row.edit_version),
		kind: row.kind === 'translate' ? 'translation' : 'source',
		origin: ORIGINS[row.kind],
		edited: Number(row.edited) === 1,
		cues: Number(row.cues),
		pendingQuran: Number(row.pending_quran),
		linesNeedingReview: Number(row.lines_needing_review),
		updatedAt: row.updated_at,
		...(row.kind === 'translate' && row.source_language ? { sourceLanguage: row.source_language } : {}),
		...(Number(row.published) === 1 ? { publishedVersion: Number(row.published_version), publishedAt: row.published_at ?? row.updated_at } : {}),
		track: source === 'machine' ? 'machine' : 'none',
		creatorTrack: source === 'creator',
	};
}

/**
 * The captions the channel works on in a language, as a draft: for what reads them on its behalf (title
 * and Short suggestions, a copied Short), never for viewers. The version viewers see with the
 * corrections made since, else the newest (shared-types readCurrentCaptions).
 */
export async function readDraft(bucket: Bucket, videoId: string, language: string): Promise<CaptionDraft | null> {
	return (await readCurrentCaptions(bucket, videoId, language))?.draft ?? null;
}

/** The same of every language of a video (one per language). */
export async function listDrafts(bucket: Bucket, videoId: string): Promise<CaptionDraft[]> {
	const keys = await currentCaptionKeys(bucket, videoId);
	const drafts = await Promise.all([...keys.values()].map(async (k) => ((await bucket.get(k)) as { json(): Promise<CaptionDraft> } | null)?.json()));
	return drafts.filter((d): d is CaptionDraft => !!d).sort((a, b) => a.language.localeCompare(b.language));
}

/** The copy version a served track's Quran text comes from ('none' with no fresh copy): part of its ETag. */
export async function quranCopyTag(mediaPrivate: Bucket | undefined): Promise<string> {
	return (await readQuranCurrent(mediaPrivate).catch(() => null))?.version ?? 'none';
}

/**
 * Fills a published track's Quran markers from our copy; references where there is no text. A
 * translated track's spans show the official translation of `edition` fetched live from Quran
 * Foundation (never machine translation): with no edition for the language, the Arabic text; QF
 * unreachable, the reference with a quran.com link.
 */
/** Quran Foundation ayat one served translated track may fetch. */
export const QF_AYAT_PER_TRACK = 120;

export async function fillServedTrack(
	vtt: string,
	language: string,
	mediaPrivate: Bucket | undefined,
	translation?: { env: QfTranslationEnv; edition: QuranTranslationEdition | null; fetchImpl?: typeof fetch },
	showQuranText = true,
): Promise<string> {
	if (!showQuranText) return fillCaptionQuranMarkers(vtt, language, async () => null);
	const arabic = async (range: string) => {
		const r = parseQuranRange(range);
		if (!r) return null;
		const passage = await readQuranPassage(mediaPrivate, r);
		if (passage.status !== 'ok') return null;
		const ok = passage as Extract<typeof passage, { status: 'ok' }>;
		const name = language.startsWith('ar') ? ok.file.name.ar : ok.file.name.simple;
		return quranCueText(ok.ayat.map((a) => a.text).join(' '), name, range, language);
	};
	// One served track asks Quran Foundation for at most QF_AYAT_PER_TRACK ayat (edge-cached); spans past
	// that show their reference and quran.com link, like a QF outage
	let ayatLeft = QF_AYAT_PER_TRACK;
	const translated = translation
		? async (range: string) => {
				if (!translation.edition) return arabic(range);
				const r = parseQuranRange(range);
				if (!r) return null;
				const ayat = r.to.surah === r.from.surah ? r.to.ayah - r.from.ayah + 1 : Infinity;
				if (ayat > ayatLeft) return null;
				ayatLeft -= ayat;
				const text = await spanTranslation(translation.env, translation.edition.id, r.from.surah, r.from.ayah, r.to.ayah, translation.fetchImpl);
				if (!text) return null;
				const passage = await readQuranPassage(mediaPrivate, r).catch(() => null);
				const name = passage && passage.status === 'ok' ? (passage as Extract<typeof passage, { status: 'ok' }>).file.name.simple : `Surah ${r.from.surah}`;
				return quranTranslationCueText(text, translation.edition.name, name, range);
			}
		: undefined;
	return fillCaptionQuranMarkers(vtt, language, arabic, translated);
}
