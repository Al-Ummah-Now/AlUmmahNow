/**
 * Playback across providers (docs/media-delivery/PROVIDERS.md). The API decides; players follow the
 * list they are given:
 *
 *   GET /api/videos/:id, playlist videoItems ─► choosePlayback ─► applyPlayback
 *       sources  = every ready provider's signed playlist, in the order to try (rules + health)
 *       playUrl  = sources[0] (clients that only know one URL), thumbnailUrl = its frame unless the
 *                  stored thumbnail is a custom or legacy image (those are never replaced)
 *       delivery = { source } (a label only)
 *   player error ─► next entry of `sources`, or GET /api/videos/:id/playback?exclude=<provider>[,…]
 *       (players that keep one URL): decided again without the failed providers, counted as a
 *       failure of the provider that failed (health) and in playback_fallback_daily.
 *
 * Every decision writes one log line, the single source of truth for "why did this play come from X":
 *   { videoId, strategy, order, ready, unhealthy, bucket, sources, chosen, reason }
 * Decisions are info (stage and QA; production runs at warn), fallbacks are warn (always kept).
 */
import {
	MEDIA_MASTER,
	MEDIA_THUMBNAIL,
	audioPackageMaster,
	blurPlay,
	blurredAudio,
	blurView,
	mediaFrameUrl,
	mediaPlayUrl,
	mediaTokenExpiry,
	effectiveRules,
	isMediaProviderId,
	isPlaybackFallbackReason,
	planSources,
	playBucket,
	unhealthyProviders,
	MEDIA_PROVIDER_IDS,
	type AudioTrackView,
	type BlurPlay,
	type BlurView,
	type MediaProviderId,
	type PlaybackFallbackReason,
	type PlaybackSource,
	type PlaybackSourceView,
	type PlaybackStrategy,
	type PlanReason,
} from '@al-ummah/shared-types';
import { blurWomenOn } from '../blur-women';
import { getSecret } from '../env-helpers';
import { logger } from '../logger';
import { noteBlurDecision } from './blur-decisions';
import { readHealth } from './health';
import { allProviders, provider, videoProviderRecords, type ProviderVideo, type ProvidersEnv } from './providers';
import { publicMp4Url } from './r2-delivery';
import { readMediaSettings } from './settings';

export type DecisionReason = PlanReason | 'url_failed' | `excluded:${PlaybackFallbackReason}` | `blur:${BlurPlay['play']}`;

export interface PlaybackDecision {
	videoId: string;
	strategy: PlaybackStrategy;
	/** The effective provider order (settings, then channel and video overrides) */
	order: MediaProviderId[];
	/** Providers whose copy is ready */
	ready: MediaProviderId[];
	unhealthy: MediaProviderId[];
	excluded?: MediaProviderId[];
	/** 0..99: the video's bucket (assign = video) or this request's draw (assign = view) */
	bucket: number;
	/** Providers in the order the player tries them */
	sources: MediaProviderId[];
	chosen: MediaProviderId | null;
	reason: DecisionReason;
	/** Providers that were ready but whose URLs could not be built */
	failed?: MediaProviderId[];
	context?: string;
}

export interface ResolvedSource {
	provider: MediaProviderId;
	playUrl: string;
	thumbnailUrl?: string;
}

export interface PlaybackChoice {
	/** The provider that plays first (a label); with nothing ready, the provider the video is on */
	source: PlaybackSource;
	sources: ResolvedSource[];
	decision: PlaybackDecision;
	/** What the player is told is blurred (docs/features/blur-women.md) */
	blur?: BlurView;
	/** The video has a blurred version: no clear address may go out beside this, also when nothing plays */
	hidesClear?: true;
	/** With `hidesClear`: the sound tracks that version has to choose from */
	audioTracks?: AudioTrackView[];
}

/** 0..99 drawn per request (assign = view). Statistics only, but never Math.random. */
function drawBucket(): number {
	// Rejection sampling: bytes 200..255 would make low buckets likelier
	const byte = new Uint8Array(1);
	do crypto.getRandomValues(byte);
	while (byte[0]! >= 200);
	return byte[0]! % 100;
}

export type PlaybackEnv = ProvidersEnv & { SEARCH_DB?: D1Database };

/** Parse `exclude=r2` / `exclude=r2,bunny` (unknown ids are ignored). */
export function parseExclude(value: string | string[] | undefined | null): MediaProviderId[] {
	const parts = (Array.isArray(value) ? value : [value ?? '']).flatMap((v) => String(v).split(','));
	const out: MediaProviderId[] = [];
	for (const p of parts.map((s) => s.trim())) if (isMediaProviderId(p) && !out.includes(p)) out.push(p);
	return out;
}

/**
 * What every choice needs besides the video: one read each, at once (kept per isolate). Never throws.
 * The third is the `blurWomen` switch. A list reads them here once and hands them to each video: until the first answer is kept, every video
 * that asks for itself is another pair of R2 reads.
 */
export const readPlaybackInputs = (env: PlaybackEnv) => Promise.all([readMediaSettings(env), readHealth(env), blurWomenOn(env)]);

export type PlaybackInputs = Awaited<ReturnType<typeof readPlaybackInputs>>;

/**
 * The blurred version of a video as its only source (docs/features/blur-women.md), or null when the
 * clear one plays: the feature is off, or there is none. Only our own storage holds
 * blurred versions, so no other provider is offered. Never throws: without an address nothing plays.
 */
async function blurredPlayback(env: PlaybackEnv, video: ProviderVideo, opts: { exclude: MediaProviderId[]; context?: string; nowSeconds?: number; inputs?: PlaybackInputs; kept?: boolean }): Promise<PlaybackChoice | null> {
	if (!(opts.inputs ? opts.inputs[2] : await blurWomenOn(env))) return null;
	if (!opts.kept) noteBlurDecision(video);
	const play = blurPlay(video);
	if (play.play === 'clear') return null;
	const sources: ResolvedSource[] = [];
	const audio = 'rendition' in play ? blurredAudio(video as never, play.rendition.rev) : null;
	const host = env.MEDIA_PUBLIC_HOST;
	if ('rendition' in play && host && !opts.exclude.includes('r2')) {
		const { rev, access } = play.rendition;
		try {
			const key = access === 'priv' ? await getSecret(env.MEDIA_SIGN_KEY, 'MEDIA_SIGN_KEY') : undefined;
			const expires = opts.nowSeconds === undefined ? undefined : mediaTokenExpiry(opts.nowSeconds);
			sources.push({
				provider: 'r2',
				playUrl: await mediaPlayUrl(host, access, video.id, rev, audio?.master ?? MEDIA_MASTER, key ? { key, expires } : undefined),
				thumbnailUrl: key ? await mediaFrameUrl(host, video.id, rev, key, expires) : await mediaPlayUrl(host, access, video.id, rev, MEDIA_THUMBNAIL),
			});
		} catch (error) {
			logger.warn('[Media] Could not build the blurred playback URL; nothing plays', { videoId: video.id, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return {
		source: 'r2',
		sources,
		blur: blurView(play),
		hidesClear: true,
		...(audio && audio.tracks.length > 1 ? { audioTracks: audio.tracks } : {}),
		decision: {
			videoId: video.id,
			strategy: 'priority',
			order: ['r2'],
			ready: 'rendition' in play ? ['r2'] : [],
			unhealthy: [],
			...(opts.exclude.length ? { excluded: opts.exclude } : {}),
			bucket: 0,
			sources: sources.map((s) => s.provider),
			chosen: sources[0]?.provider ?? null,
			reason: `blur:${play.play}`,
			...(opts.context ? { context: opts.context } : {}),
		},
	};
}

/**
 * What plays. With `blurWomen` on it is the blurred version, unless `clear` asks for the other one: the
 * switch on the video (endpoints/video/videoPlayback.ts VideoClearPlayback), and Studio's timeline for
 * those who edit the video (endpoints/studio/projects.ts StudioSourceGet). `kept`: the record was kept from an
 * earlier request, so the guard asks the index, which may be newer, instead of taking this decision.
 */
export async function choosePlayback(
	env: PlaybackEnv,
	video: ProviderVideo,
	opts: { exclude?: MediaProviderId | MediaProviderId[]; reason?: PlaybackFallbackReason; context?: string; draw?: () => number; nowSeconds?: number; inputs?: PlaybackInputs; clear?: true; kept?: boolean } = {},
): Promise<PlaybackChoice> {
	const exclude = opts.exclude === undefined ? [] : Array.isArray(opts.exclude) ? opts.exclude : [opts.exclude];
	const blurred = opts.clear ? null : await blurredPlayback(env, video, { exclude, context: opts.context, nowSeconds: opts.nowSeconds, inputs: opts.inputs, kept: opts.kept });
	if (blurred) return blurred;
	const [settings, health] = opts.inputs ?? await readPlaybackInputs(env);
	const rules = effectiveRules(settings, video.channelId ? settings.channels[video.channelId] : undefined, video.mediaOverride);
	const records = videoProviderRecords(video);
	const ready = records.filter((r) => r.status === 'ready').map((r) => r.provider);
	const enabled = MEDIA_PROVIDER_IDS.filter((p) => settings.providers[p].enabled);
	const unhealthy = unhealthyProviders(health, settings.health);
	const bucket = playBucket(rules, video.id, opts.draw ?? drawBucket);
	// Extra audio tracks play only from R2's demuxed package (wiki AUN-MULTI-AUDIO MA4): R2 goes first
	// whatever the split, Bunny (original audio only) stays the fallback; a disabled R2 is still skipped
	const audioFirst = !!audioPackageMaster(video);
	const planRules = audioFirst ? { ...rules, strategy: 'priority' as const, order: ['r2' as const, ...rules.order.filter((p) => p !== 'r2')] } : rules;
	const plan = planSources({ rules: planRules, enabled, ready, unhealthy, exclude, bucket });

	const sources: ResolvedSource[] = [];
	const failed: MediaProviderId[] = [];
	// Each provider's URLs at once (signing keys are read from secrets on a cold isolate), in the plan's order
	const built = await Promise.all(
		plan.order.map(async (id) => {
			try {
				return await provider(id).playback(env, video, records.find((r) => r.provider === id)!, { nowSeconds: opts.nowSeconds });
			} catch (error) {
				logger.warn('[Media] Could not build playback URLs; trying the next provider', { videoId: video.id, provider: id, error: error instanceof Error ? error.message : String(error) });
				return null;
			}
		}),
	);
	plan.order.forEach((id, i) => {
		const urls = built[i];
		if (urls) sources.push({ provider: id, ...urls });
		else failed.push(id);
	});
	// Nothing playable yet: the label names the provider the video is on (the view keeps its stored URLs)
	const holder = rules.order.find((p) => records.some((r) => r.provider === p)) ?? records[0]?.provider ?? 'bunny';
	const reason: DecisionReason = exclude.length ? `excluded:${opts.reason ?? 'other'}` : !sources.length && failed.length ? 'url_failed' : plan.reason;
	return {
		source: sources[0]?.provider ?? holder,
		sources,
		decision: {
			videoId: video.id,
			strategy: rules.strategy,
			order: rules.order,
			ready,
			unhealthy,
			...(exclude.length ? { excluded: exclude } : {}),
			bucket,
			sources: sources.map((s) => s.provider),
			chosen: sources[0]?.provider ?? null,
			reason,
			...(failed.length ? { failed } : {}),
			...(opts.context ? { context: opts.context } : {}),
		},
	};
}

export function logDecision(d: PlaybackDecision): void {
	if (d.excluded?.length || d.failed?.length) logger.warn('[Media] Playback fell back', { ...d });
	else logger.info('[Media] Playback decision', { ...d });
}

/** Fields of a video view this rewrites. */
interface PlayableView {
	playUrl?: string;
	/** Stable public MP4 for search engines (D-SEO-11); public R2 videos only */
	contentUrl?: string;
	thumbnailUrl?: string;
	thumbnailType?: string;
	thumbnailSizes?: Record<string, string>;
	delivery?: { source?: PlaybackSource };
	sources?: PlaybackSourceView[];
	blur?: BlurView;
	audioTracks?: AudioTrackView[];
	videoUrl?: string;
}

/**
 * The stored thumbnail may be swapped for the playing provider's frame only when it is one of the
 * providers' automatic frames of this video. Custom thumbnails and legacy (imported) images are
 * never replaced (owner, 2026-11-10).
 */
function replaceableThumbnail(video: ProviderVideo, url: string | undefined): boolean {
	if (video.thumbnailType === 'custom' || video.thumbnailSource === 'selected' || !url) return false;
	return allProviders().some((p) => p.isOwnAutoThumbnail(video, url));
}

/** Point the view at the chosen sources: the list, playUrl = the first, and its frame when replaceable. */
export function applyPlayback<T extends object>(view: T, choice: PlaybackChoice, video?: ProviderVideo): T {
	const v = view as unknown as PlayableView;
	const first = choice.sources[0];
	if (first) {
		v.playUrl = first.playUrl;
		const subject = video ?? (view as unknown as ProviderVideo);
		if (first.thumbnailUrl && replaceableThumbnail(subject, v.thumbnailUrl)) {
			v.thumbnailUrl = first.thumbnailUrl;
			// Size variants of another provider's frame would show a different image
			delete v.thumbnailSizes;
		}
	}
	if (choice.blur) v.blur = choice.blur;
	if (choice.hidesClear) {
		// The view has the clear version's
		if (choice.audioTracks) v.audioTracks = choice.audioTracks;
		else delete v.audioTracks;
		// The stored addresses are the clear version's
		delete v.contentUrl;
		delete v.videoUrl;
		if (!first) {
			delete v.playUrl;
			if (replaceableThumbnail(video ?? (view as unknown as ProviderVideo), v.thumbnailUrl)) {
				delete v.thumbnailUrl;
				delete v.thumbnailSizes;
			}
		}
	}
	v.sources = choice.sources.map((s) => ({ provider: s.provider, src: s.playUrl, type: 'application/x-mpegURL' as const }));
	v.delivery = { source: choice.source };
	return view;
}

/** Choose, log and apply (the read paths). `kept`: as in choosePlayback. Never throws: on any error the view keeps its stored URLs. */
export async function withPlayback<T extends object>(env: PlaybackEnv, video: ProviderVideo, view: T, context?: string, inputs?: PlaybackInputs, kept = false): Promise<T> {
	// Whatever source plays, a public video with an R2 MP4 names it for search engines
	const mp4 = env.MEDIA_PUBLIC_HOST ? publicMp4Url(env, video) : null;
	if (mp4) (view as unknown as PlayableView).contentUrl = mp4;
	try {
		const choice = await choosePlayback(env, video, { context, inputs, kept });
		logDecision(choice.decision);
		return applyPlayback(view, choice, video);
	} catch (error) {
		logger.warn('[Media] Playback choice failed; serving the stored URLs', { videoId: video.id, error: error instanceof Error ? error.message : String(error) });
		(view as unknown as PlayableView).delivery = { source: 'bunny' };
		return view;
	}
}

/** One count per fallback in playback_fallback_daily (best effort). */
export async function countFallback(
	env: Pick<PlaybackEnv, 'SEARCH_DB'>,
	row: { day: string; requested: PlaybackSource; actual: PlaybackSource; reason: PlaybackFallbackReason; column: 'server_fallbacks' | 'qoe_sessions' },
): Promise<void> {
	if (!env.SEARCH_DB) return;
	try {
		await env.SEARCH_DB.prepare(
			`INSERT INTO playback_fallback_daily (day, requested, actual, reason, server_fallbacks, qoe_sessions) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
			 ON CONFLICT (day, requested, actual, reason) DO UPDATE SET server_fallbacks = server_fallbacks + excluded.server_fallbacks, qoe_sessions = qoe_sessions + excluded.qoe_sessions`,
		)
			.bind(row.day, row.requested, row.actual, row.reason, row.column === 'server_fallbacks' ? 1 : 0, row.column === 'qoe_sessions' ? 1 : 0)
			.run();
	} catch (error) {
		logger.warn('[Media] Could not count a fallback', { error: error instanceof Error ? error.message : String(error) });
	}
}

export function parseFallbackReason(value: string | undefined | null): PlaybackFallbackReason {
	return value && isPlaybackFallbackReason(value) ? value : 'other';
}
