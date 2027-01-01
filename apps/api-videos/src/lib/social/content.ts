/**
 * What a social post or webhook says about an event: the public facts of a video, Short, live stream or
 * community post, read at send time (so an edit before the post goes out is honoured, and something made
 * private meanwhile is never announced).
 */
import {
	PostStatus,
	PostType,
	isPostLocale,
	isShort,
	isVideoPubliclyVisible,
	localizedChannelNames,
	shareCardId,
	shortLinkUrl,
	shownPost,
	type CommunityPost,
	type SocialEvent,
	type SocialLanguage,
	type SocialWebhookPayload,
	type VideoObject,
	shortVideoTitle,
	trimTrailingSlashes,
} from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { ANY_READER, canOpenPost } from '../community-posts';
import { readStream, type StreamsEnv } from '../live/streams';
import { loadPublicPlay, type PublicPlayEnv } from '../media/public-play';
import { logger } from '../logger';
import { videosWebOrigin } from '../brand';
import { blurWomenOn } from '../blur-women';
import { picturesToSend } from '../media/picture-blur';
import { guardTexts } from '../media/blur-guard';
import { brandOfEnv, shortLinkOriginFor } from '@al-ummah/tenancy';
import { hydrateDesignedCard } from '../cards/publish';

export interface SocialContentEnv {
	videos: R2Bucket;
	channels: R2Bucket;
	community_posts?: R2Bucket;
	VIDEOS_WEB_URL?: string;
}

interface ChannelRecord {
	id: string;
	name?: string;
	nameLocalized?: Record<string, string>;
	handle?: string;
	isDeleted?: boolean;
	isHidden?: boolean;
	isPrivate?: boolean;
	isSuspended?: boolean;
}

export interface SocialContent {
	event: SocialEvent;
	entityId: string;
	channelId: string;
	channel: { id: string; name: Record<SocialLanguage, string>; handle?: string; url: string };
	title: Record<SocialLanguage, string>;
	/** Community post text */
	text?: string;
	/**
	 * A community post with a copy in the other language (scholar publishing links the copies with a translationKey):
	 * it goes only to accounts that post in its own language, so a channel posting in Arabic gets the Arabic copy
	 * and not both. A post without a copy goes to every account, in whatever language it is written.
	 */
	onlyFor?: SocialLanguage;
	/** The page, per language (a short link where the environment has one: it counts clicks) */
	url: Record<SocialLanguage, string>;
	canonicalUrl: Record<SocialLanguage, string>;
	thumbnailUrl?: string;
	/**
	 * The picture a post about this goes out with, best first (wiki AUN-SOCIAL, cover on social): a video's or Short's
	 * own thumbnail (custom or legacy, never replaced), then its 1200x630 share card (always a JPEG); a post's first
	 * picture or its shared video's thumbnail; a live stream's channel card (a stream has no cover of its own). The
	 * networks that upload the picture themselves (Telegram's photo, Bluesky's link card) try them in order, so the
	 * post never depends on the network's crawler reading our page. Absent: nothing to show, a text post.
	 */
	coverUrls?: string[];
	/**
	 * The page's own link-preview image (og:image, 1200x630) per language, as the web page sets it (apps/web: watch
	 * page videoCardUrl, live page and channel channelCardUrl, post page postCardUrl): what X and Mastodon build their
	 * card from. Studio's post preview shows it.
	 */
	shareCardUrl?: Record<SocialLanguage, string>;
	video?: { url: string; durationSeconds: number; width: number | null; height: number | null };
	/** A community post's images, in order: its cards (a cards post) or its photos (an image post) */
	images?: SocialImage[];
	/** A Quran card whose images for the current Quran copy are still being drawn, or a picture that waits for its check: try again shortly */
	imagesPending?: boolean;
	durationSeconds?: number;
	publishedAt?: string;
}

export interface SocialImage {
	url: string;
	width: number | null;
	height: number | null;
	/** What the image says (a card's text and source), for the networks that take alt text */
	alt: string | null;
}

/** The images a post takes to social: its cards in card order, else an image post's photos. */
export function postImages(post: Pick<CommunityPost, 'type' | 'slides' | 'images'>): SocialImage[] {
	if (post.slides?.length) {
		return post.slides
			.filter((s) => !!s.image?.url)
			.map((s) => ({
				url: s.image.url,
				width: s.image.width ?? null,
				height: s.image.height ?? null,
				alt: s.image.alt?.trim() || [s.heading, s.body].filter(Boolean).join('\n\n').trim() || null,
			}));
	}
	if (post.type !== PostType.IMAGE) return [];
	return (post.images ?? []).filter((i) => !!i.url).map((i) => ({ url: i.url, width: i.width || null, height: i.height || null, alt: i.caption?.trim() || null }));
}

/** The channel page's link-preview image: its 1200x630 card, mirrored on Arabic pages. */
export function channelCardUrls(origin: string, channelId: string): Record<SocialLanguage, string> {
	const base = `${origin}/og/c/${encodeURIComponent(channelId)}.jpg`;
	return { en: base, ar: `${base}?lang=ar` };
}

export function webOrigin(env: Pick<SocialContentEnv, 'VIDEOS_WEB_URL'>): string {
	return trimTrailingSlashes(env.VIDEOS_WEB_URL || videosWebOrigin(env));
}

const both = (en: string, ar?: string | null): Record<SocialLanguage, string> => ({ en, ar: ar || en });

async function readChannel(env: SocialContentEnv, channelId: string): Promise<ChannelRecord | null> {
	const channel = await new R2Repository<ChannelRecord>(env.channels).getObject(channelId);
	if (!channel || channel.isDeleted || channel.isHidden || channel.isPrivate || channel.isSuspended) return null;
	return { ...channel, id: channelId };
}

function channelPart(env: SocialContentEnv, channel: ChannelRecord) {
	const names = localizedChannelNames(channel as never);
	const name = channel.name?.trim() || names.en || Object.values(names)[0] || '';
	const origin = webOrigin(env);
	return {
		id: channel.id,
		name: both(names.en || name, names.ar || name),
		...(channel.handle ? { handle: channel.handle } : {}),
		url: channel.handle ? `${origin}/en/@${channel.handle}` : `${origin}/en/channels/${encodeURIComponent(channel.id)}`,
	};
}

function links(env: SocialContentEnv, canonical: (lang: SocialLanguage) => string, target: Parameters<typeof shortLinkUrl>[1] | null) {
	const shortOrigin = shortLinkOriginFor(webOrigin(env));
	const canonicalUrl = { en: canonical('en'), ar: canonical('ar') };
	const url = {
		en: (target && shortLinkUrl(shortOrigin, target)) || canonicalUrl.en,
		ar: (target && shortLinkUrl(shortOrigin, target, { lang: 'ar' })) || canonicalUrl.ar,
	};
	return { url, canonicalUrl };
}

/** The content of an event, or null when it is no longer public (deleted, private, hidden, channel gone). */
export async function loadSocialContent(env: SocialContentEnv, channelId: string, event: SocialEvent, entityId: string, opts: { playable?: boolean } = {}): Promise<SocialContent | null> {
	const content = await readContent(env, channelId, event, entityId, opts);
	if (!content) return null;
	// Its pictures were chosen for other sites already (picturesToSend)
	const { title, text, images, channel } = content;
	const guarded = await guardTexts(env as never, { title, text, name: channel.name, alts: Object.fromEntries((images ?? []).map(({ alt }, i) => [`n${i}`, alt])) });
	const words = (names?: Partial<Record<SocialLanguage, string>>): Record<SocialLanguage, string> => ({ en: names?.en ?? '', ar: names?.ar ?? '' });
	return {
		...content,
		title: words(guarded.title),
		...(text === undefined ? {} : { text: guarded.text ?? '' }),
		channel: { ...channel, name: words(guarded.name) },
		...(images ? { images: images.map((image, i) => ({ ...image, alt: guarded.alts[`n${i}`] ?? null })) } : {}),
	};
}

async function readContent(env: SocialContentEnv, channelId: string, event: SocialEvent, entityId: string, opts: { playable?: boolean }): Promise<SocialContent | null> {
	const channel = await readChannel(env, channelId);
	if (!channel) return null;
	const origin = webOrigin(env);
	const base = { event, entityId, channelId, channel: channelPart(env, channel) };

	if (event === 'video' || event === 'short') {
		const video = await new R2Repository<VideoObject>(env.videos).getObject(entityId);
		if (!video || video.channelId !== channelId || !isVideoPubliclyVisible(video as never)) return null;
		const short = isShort(video as never);
		// Feeds need no MP4 (opts.playable false): skips the playback lookup
		const play = opts.playable === false ? null : await loadPublicPlay(env as unknown as PublicPlayEnv, entityId).catch((error) => {
			logger.warn('[Social] Playable lookup failed', { videoId: entityId, error: error instanceof Error ? error.message : String(error) });
			return null;
		});
		const path = short ? 'shorts' : 'video';
		const titles = (video as { titleLocalized?: Record<string, string> }).titleLocalized ?? {};
		const title = video.title || titles.en || titles.ar || '';
		return {
			...base,
			title: both(titles.en || title, titles.ar || title),
			...links(env, (lang) => `${origin}/${lang}/${path}/${encodeURIComponent(entityId)}`, { kind: short ? 'short' : 'video', id: entityId }),
			thumbnailUrl: `${origin}/thumb/${encodeURIComponent(entityId)}.jpg`,
			coverUrls: [`${origin}/thumb/${encodeURIComponent(entityId)}.jpg`, `${origin}/og/v/${encodeURIComponent(entityId)}.jpg`],
			shareCardUrl: { en: `${origin}/og/v/${encodeURIComponent(entityId)}.jpg`, ar: `${origin}/og/v/${encodeURIComponent(entityId)}.jpg` },
			...(play?.mp4?.url ? { video: { url: play.mp4.url, durationSeconds: Number(video.duration) || 0, width: play.width, height: play.height } } : {}),
			durationSeconds: Number(video.duration) || undefined,
			publishedAt: (video as { publishedAt?: string }).publishedAt || video.dateCreated,
		};
	}

	if (event === 'live') {
		const stream = await readStream(env as unknown as StreamsEnv, entityId);
		if (!stream || stream.channelId !== channelId || stream.isTest || stream.status === 'cancelled' || (stream as { isPrivate?: boolean }).isPrivate) return null;
		return {
			...base,
			title: both(stream.title || ''),
			...links(env, (lang) => `${origin}/${lang}/live/${encodeURIComponent(entityId)}`, null),
			coverUrls: [`${origin}/og/c/${encodeURIComponent(channelId)}.jpg`],
			shareCardUrl: channelCardUrls(origin, channelId),
			publishedAt: stream.actualStartTime,
		};
	}

	// Community post
	if (!env.community_posts) return null;
	const obj = await env.community_posts.get(`posts/${channelId}/${entityId}.json`);
	if (!obj) return null;
	let post = shownPost((await obj.json()) as CommunityPost);
	if (post.status !== PostStatus.PUBLISHED && post.status !== PostStatus.SCHEDULED) return null;
	if (!canOpenPost(post, ANY_READER)) return null;
	// A Quran card keeps its verse in Content Sync: its text and the images of the current copy are filled in the way
	// readers get them (feeds and previews skip it, like the playback lookup)
	let imagesPending = false;
	if (post.designedCard?.quran && opts.playable !== false) {
		post = await hydrateDesignedCard(env as never, post);
		imagesPending = !post.slides?.length;
	}
	// What other sites get of a picture while women are blurred (docs/features/blur-women.md §Uploaded pictures)
	const own = post as { article?: { title?: string; coverUrl?: string | null }; gif?: { url?: string } };
	const named = [...postImages(post).map((i) => i.url), post.images?.[0]?.url, own.article?.coverUrl, own.gif?.url].filter((u): u is string => !!u);
	const sent = await picturesToSend(env as never, [...new Set(named)], await blurWomenOn(env), brandOfEnv(env));
	const shown = (url: string | null | undefined): string | undefined => {
		const to = url ? sent.get(url) : null;
		return to && to !== 'waits' ? to : undefined;
	};
	// A post goes out without its picture never because of a check that is still going on
	imagesPending ||= [...sent.values()].includes('waits');
	const text = (post.content ?? '').trim() || (post as { article?: { title?: string } }).article?.title || '';
	const images = postImages(post).flatMap((i) => (shown(i.url) ? [{ ...i, url: shown(i.url)! }] : []));
	const thumbnailUrl = shown(post.images?.[0]?.url) || images[0]?.url;
	// A post that shares a video shows that video's cover, like its page's link preview; an article its cover
	const sharedVideo = post.videoId ? encodeURIComponent(post.videoId) : null;
	const articleCover = shown(own.article?.coverUrl);
	const picture = thumbnailUrl || (articleCover && /^https:\/\//.test(articleCover) ? articleCover : undefined);
	const coverUrls = picture ? [picture] : sharedVideo ? [`${origin}/thumb/${sharedVideo}.jpg`, `${origin}/og/v/${sharedVideo}.jpg`] : [];
	// The post page's og:image (apps/web lib/seo/post.ts postCardUrl): its picture, else its video, else its channel
	const pagePicture = [shown(post.images?.[0]?.url), articleCover, shown(own.gif?.url)].find((u): u is string => typeof u === 'string' && /^https:\/\//.test(u));
	const shareCardUrl: Record<SocialLanguage, string> = pagePicture
		? { en: `${origin}/og/i/${shareCardId(pagePicture)}.jpg`, ar: `${origin}/og/i/${shareCardId(pagePicture)}.jpg` }
		: sharedVideo
			? { en: `${origin}/og/v/${sharedVideo}.jpg`, ar: `${origin}/og/v/${sharedVideo}.jpg` }
			: channelCardUrls(origin, channelId);
	// A cards post or an article has its own title, kept whole; other posts are named by their first line
	const title = (post.title ?? '').trim() || (post.article?.title ?? '').trim() || shortVideoTitle(text.split('\n')[0]!, 120);
	const onlyFor = post.translationKey && isPostLocale(post.locale) ? post.locale : undefined;
	return {
		...base,
		title: both(title),
		text: text || title,
		...(onlyFor ? { onlyFor } : {}),
		...links(env, (lang) => `${origin}/${lang}/post/${encodeURIComponent(entityId)}`, { kind: 'post', id: entityId }),
		...(thumbnailUrl ? { thumbnailUrl } : {}),
		...(coverUrls.length ? { coverUrls } : {}),
		shareCardUrl,
		...(images.length ? { images } : {}),
		...(imagesPending ? { imagesPending } : {}),
		publishedAt: post.scheduledAt || post.createdAt,
	};
}

/** The public payload a webhook receives for an event. */
export function webhookData(c: SocialContent): NonNullable<SocialWebhookPayload['data']> {
	return {
		id: c.entityId,
		kind: c.event,
		title: c.title.en,
		titleLocalized: c.title,
		...(c.text ? { text: c.text } : {}),
		url: c.canonicalUrl.en,
		...(c.url.en !== c.canonicalUrl.en ? { shortUrl: c.url.en } : {}),
		...(c.thumbnailUrl ? { thumbnailUrl: c.thumbnailUrl } : {}),
		...(c.durationSeconds ? { durationSeconds: Math.round(c.durationSeconds) } : {}),
		...(c.publishedAt ? { publishedAt: c.publishedAt } : {}),
	};
}
