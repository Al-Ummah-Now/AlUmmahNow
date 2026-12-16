/**
 * Telegram (spec §5.4, §6.3): the platform's bot posts to channels and groups that added it as an admin. No
 * OAuth: a channel connects by posting a one-time code in its Telegram channel (connect.ts). Videos up to 50 MB
 * go as native video (the cloud Bot API's upload limit); a link post gets Telegram's large link preview. A post with
 * images (a cards post's cards) goes as photo albums of up to 10 in order (sendMediaGroup; one photo: sendPhoto),
 * the text as the first album's caption, or, longer than a caption's 1,024 characters, as a reply after the albums.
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
				msg = await tgCall<TgMessage>(ctx.fetch, creds.botToken, 'sendMessage', {
					chat_id: chatId,
					text: post.text,
					...(post.link ? { link_preview_options: { url: post.link, prefer_large_media: true, show_above_text: false } } : {}),
				});
			}
			const url = messageUrl(ctx, msg);
			return { remoteId: String(msg.message_id), ...(url ? { url } : {}) };
		},
	};
}
