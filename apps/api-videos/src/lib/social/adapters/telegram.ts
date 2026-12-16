/**
 * Telegram (spec §5.4, §6.3): the platform's bot posts to channels and groups that added it as an admin. No
 * OAuth: a channel connects by posting a one-time code in its Telegram channel (connect.ts). Videos up to 50 MB
 * go as native video (the cloud Bot API's upload limit); a link post gets Telegram's large link preview. A post with
 * images (a cards post's cards) goes as photo albums of up to 10 in order (sendMediaGroup; one photo: sendPhoto),
 * the text as the first album's caption, or, longer than a caption's 1,024 characters, as a reply after the albums.
 *
 * A link post with a cover (a video's or Short's thumbnail, a post's picture, a live stream's channel card) goes as
 * that picture (sendPhoto) with the text and link as its caption, the same caption/reply split as the albums. Telegram's
 * link preview is its own crawl of our page, cached on first sight: when it failed or caught the page too early the
 * post went out with no picture. The preview is now only the fallback, when no cover can be downloaded as a JPEG or
 * PNG or Telegram refuses the photo; the delivery keeps the reason (PostResult.note).
 */
import { SOCIAL_NETWORK_RULES, measureText, planSocialImages } from '@al-ummah/shared-types';
import { call, download, downloadImage, imageFileName, NetworkError, publishParts, type Adapter, type AdapterContext, type PostRequest, type PostResult, type PublishedPart } from './types';

export const TELEGRAM_API = 'https://api.telegram.org';

export interface TelegramCredentials {
	botToken: string;
	/** @username of the bot, without @ (from getMe) */
	botUsername?: string;
}

interface TgResponse<T> {
	ok: boolean;
	result?: T;
	error_code?: number;
	description?: string;
	parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

export async function tgCall<T>(f: typeof fetch, botToken: string, method: string, body: Record<string, unknown> | FormData): Promise<T> {
	const init: RequestInit =
		body instanceof FormData ? { method: 'POST', body } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
	const res = await call(f, `${TELEGRAM_API}/bot${botToken}/${method}`, init, 'Telegram', method);
	let j: TgResponse<T>;
	try {
		j = (await res.json()) as TgResponse<T>;
	} catch {
		throw new NetworkError(`Telegram ${method}: HTTP ${res.status}`, res.status >= 500 ? 'retry' : 'fatal');
	}
	if (j.ok && j.result !== undefined) return j.result;
	const code = j.error_code ?? res.status;
	const message = `Telegram ${method}: ${code} ${j.description ?? ''}`.trim();
	if (code === 429) throw new NetworkError(message, 'retry', j.parameters?.retry_after);
	if (code >= 500) throw new NetworkError(message, 'retry');
	// Bot removed from the chat, or lost the right to post: the connection needs the channel's attention
	if (code === 403 || /not enough rights|chat not found|bot was kicked/i.test(j.description ?? '')) throw new NetworkError(message, 'auth');
	if (code === 401) throw new NetworkError('Telegram: the bot token was refused', 'fatal');
	throw new NetworkError(message, 'fatal');
}

export async function tgGetMe(f: typeof fetch, botToken: string): Promise<{ id: number; username: string }> {
	return tgCall(f, botToken, 'getMe', {});
}

export async function tgSetWebhook(f: typeof fetch, botToken: string, url: string, secret: string): Promise<void> {
	await tgCall(f, botToken, 'setWebhook', { url, secret_token: secret, allowed_updates: ['my_chat_member', 'channel_post', 'message'], drop_pending_updates: true });
}

interface TgMessage {
	message_id: number;
	chat: { id: number; username?: string };
}

function messageUrl(ctx: AdapterContext, msg: TgMessage): string | undefined {
	const username = msg.chat.username || ctx.account.handle.replace(/^@/, '');
	return username ? `https://t.me/${username}/${msg.message_id}` : undefined;
}

const part = (ctx: AdapterContext, msg: TgMessage): PublishedPart => {
	const url = messageUrl(ctx, msg);
	return { id: String(msg.message_id), ...(url ? { url } : {}) };
};

/** What Telegram reliably shows as a photo: JPEG or PNG, by their bytes (a declared type can be wrong). */
export function photoType(bytes: Uint8Array): 'image/jpeg' | 'image/png' | null {
	if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
	if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
	return null;
}

/** Telegram refused the picture itself (not the chat, not the bot): the post can still go out as a link. */
const PHOTO_REFUSED = /PHOTO_|IMAGE_PROCESS_FAILED|wrong type of the web page content|failed to get HTTP URL content|wrong file/i;

type Photo = { bytes: Uint8Array; type: 'image/jpeg' | 'image/png' };

/** The first cover that downloads as a JPEG or PNG within Telegram's size limit, else why none did. */
async function downloadCover(ctx: AdapterContext, urls: string[]): Promise<{ photo: Photo } | { reason: string }> {
	const rules = SOCIAL_NETWORK_RULES.telegram;
	const reasons: string[] = [];
	for (let i = 0; i < urls.length; i++) {
		try {
			const img = await downloadImage(ctx.fetch, { url: urls[i]! }, i, rules.maxImageBytes, 'Telegram');
			const type = photoType(img.bytes);
			if (type) return { photo: { bytes: img.bytes, type } };
			reasons.push(`cover ${i + 1} is not a JPEG or PNG`);
		} catch (error) {
			reasons.push(`cover ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { reason: reasons.join('; ') || 'no cover' };
}

/**
 * The cover as the post's photo: the text (with its link) as the caption, or, longer than a caption, the photo first
 * and the text as a reply to it. `refused` when Telegram refused the picture before anything went out.
 */
async function publishCover(ctx: AdapterContext, creds: TelegramCredentials, chatId: string, post: PostRequest, photo: Photo | null): Promise<PostResult | { refused: string }> {
	const rules = SOCIAL_NETWORK_RULES.telegram;
	const text = post.text.trim();
	const fits = measureText(rules, text) <= rules.maxCaption;
	const steps: Array<(done: PublishedPart[]) => Promise<PublishedPart>> = [
		async () => {
			if (!photo) throw new NetworkError('Telegram sendPhoto: the cover is missing', 'retry');
			const form = new FormData();
			form.append('chat_id', chatId);
			form.append('photo', new Blob([photo.bytes], { type: photo.type }), imageFileName(0, photo.type));
			if (fits && text) form.append('caption', text);
			return part(ctx, await tgCall<TgMessage>(ctx.fetch, creds.botToken, 'sendPhoto', form));
		},
	];
	if (!fits) {
		steps.push(async (done) =>
			part(
				ctx,
				await tgCall<TgMessage>(ctx.fetch, creds.botToken, 'sendMessage', {
					chat_id: chatId,
					text,
					reply_parameters: { message_id: Number(done[0]!.id), allow_sending_without_reply: true },
					// The photo above already shows the cover; the link stays a link
					link_preview_options: { is_disabled: true },
				}),
			),
		);
	}
	try {
		const parts = await publishParts(ctx, steps);
		return { remoteId: parts[0]!.id, ...(parts[0]!.url ? { url: parts[0]!.url } : {}) };
	} catch (error) {
		const nothingSent = !ctx.progress?.parts.length;
		if (nothingSent && error instanceof NetworkError && error.kind === 'fatal' && PHOTO_REFUSED.test(error.message)) return { refused: error.message };
		throw error;
	}
}

/** A text post; its link (if any) as Telegram's large link preview. */
async function publishLink(ctx: AdapterContext, creds: TelegramCredentials, chatId: string, post: PostRequest): Promise<TgMessage> {
	return tgCall<TgMessage>(ctx.fetch, creds.botToken, 'sendMessage', {
		chat_id: chatId,
		text: post.text,
		...(post.link ? { link_preview_options: { url: post.link, prefer_large_media: true, show_above_text: false } } : {}),
	});
}

/** The post's images as albums, in order; the text as the first caption or as a reply after the albums. */
async function publishImages(ctx: AdapterContext, creds: TelegramCredentials, chatId: string, post: PostRequest): Promise<PostResult> {
	const rules = SOCIAL_NETWORK_RULES.telegram;
	const images = post.images ?? [];
	const text = post.text.trim();
	const plan = planSocialImages('telegram', images.length, { textLength: measureText(rules, text) });
	const steps: Array<(done: PublishedPart[]) => Promise<PublishedPart>> = plan.parts.map((p) => async () => {
		const form = new FormData();
		form.append('chat_id', chatId);
		const files: Array<{ bytes: Uint8Array; type: string }> = [];
		// One at a time: a 10-photo album stays well inside the Worker's memory
		for (let i = p.first; i < p.first + p.count; i++) files.push(await downloadImage(ctx.fetch, images[i]!, i, rules.maxImageBytes, 'Telegram'));
		if (p.count === 1) {
			form.append('photo', new Blob([files[0]!.bytes], { type: files[0]!.type }), imageFileName(p.first, files[0]!.type));
			if (p.withText) form.append('caption', text);
			return part(ctx, await tgCall<TgMessage>(ctx.fetch, creds.botToken, 'sendPhoto', form));
		}
		const media = files.map((f, j) => ({ type: 'photo', media: `attach://photo${j}`, ...(j === 0 && p.withText ? { caption: text } : {}) }));
		form.append('media', JSON.stringify(media));
		files.forEach((f, j) => form.append(`photo${j}`, new Blob([f.bytes], { type: f.type }), imageFileName(p.first + j, f.type)));
		const sent = await tgCall<TgMessage[]>(ctx.fetch, creds.botToken, 'sendMediaGroup', form);
		if (!sent[0]) throw new NetworkError('Telegram sendMediaGroup: no message came back', 'retry');
		return part(ctx, sent[0]);
	});
	if (plan.textAfter) {
		steps.push(async (done: PublishedPart[]) =>
			part(
				ctx,
				await tgCall<TgMessage>(ctx.fetch, creds.botToken, 'sendMessage', {
					chat_id: chatId,
					text,
					reply_parameters: { message_id: Number(done[0]!.id), allow_sending_without_reply: true },
					// The albums already show the post; the link stays a link
					link_preview_options: { is_disabled: true },
				}),
			),
		);
	}
	const parts = await publishParts(ctx, steps);
	return { remoteId: parts[0]!.id, ...(parts[0]!.url ? { url: parts[0]!.url } : {}) };
}

export function telegramAdapter(creds: TelegramCredentials): Adapter {
	return {
		network: 'telegram',
		async publish(ctx, post): Promise<PostResult> {
			const chatId = ctx.tokens.chatId || ctx.account.remoteId;
			if (!post.video && post.images?.length) return publishImages(ctx, creds, chatId, post);
			let note: string | undefined;
			if (!post.video && post.cover?.urls.length) {
				// A retry after the photo went out carries on with the reply; it needs no download
				const resumed = !!ctx.progress?.parts.length;
				const got = resumed ? null : await downloadCover(ctx, post.cover.urls);
				if (resumed || (got && 'photo' in got)) {
					const sent = await publishCover(ctx, creds, chatId, post, got && 'photo' in got ? got.photo : null);
					if (!('refused' in sent)) return sent;
					note = `cover_not_sent: Telegram refused the photo (${sent.refused}); sent with its link preview`;
				} else if (got && 'reason' in got) {
					note = `cover_not_sent: ${got.reason}; sent with Telegram's link preview`;
				}
			}
			let msg: TgMessage;
			if (post.video) {
				const rules = SOCIAL_NETWORK_RULES.telegram;
				if (post.video.bytes && post.video.bytes > rules.maxVideoBytes) {
					throw new NetworkError(`the video is ${Math.round(post.video.bytes / 1048576)} MB; Telegram bots can send up to 50 MB`, 'fatal');
				}
				const file = await download(ctx.fetch, post.video.url, rules.maxVideoBytes, 'Telegram');
				const form = new FormData();
				form.append('chat_id', chatId);
				form.append('caption', post.text);
				form.append('supports_streaming', 'true');
				if (post.video.durationSeconds) form.append('duration', String(Math.round(post.video.durationSeconds)));
				if (post.video.width) form.append('width', String(post.video.width));
				if (post.video.height) form.append('height', String(post.video.height));
				form.append('video', new Blob([file.bytes], { type: 'video/mp4' }), 'video.mp4');
				msg = await tgCall<TgMessage>(ctx.fetch, creds.botToken, 'sendVideo', form);
			} else {
				msg = await publishLink(ctx, creds, chatId, post);
			}
			const url = messageUrl(ctx, msg);
			return { remoteId: String(msg.message_id), ...(url ? { url } : {}), ...(note ? { note } : {}) };
		},
	};
}
