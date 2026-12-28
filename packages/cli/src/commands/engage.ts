/**
 * Group E, part 1 on the command line (wiki AUN-AGENTS §5.2): playlists, live streams, live chat
 * and comments.
 *
 * - `aun live ingest` hides the stream key unless --reveal-key (AGT-D11).
 * - Ending a live stream, or deleting one that is live, is confirmed (--yes).
 */
import { agentCopy } from '@al-ummah/shared-types';
import { UsageError } from '../args';
import { table, type Context } from '../context';

function arg(ctx: Context, index: number, what: string): string {
	const value = ctx.args.positionals[index];
	if (!value) throw new UsageError(`Missing <${what}>`);
	return value;
}

const opt = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> => (value === undefined || value === '' ? {} : ({ [key]: value } as Record<K, V>));

function idList(ctx: Context, name = 'ids'): string[] {
	const list = (ctx.args.str(name) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
	if (!list.length) throw new UsageError(`Missing --${name} <id,id,…>`);
	return list;
}

function show(ctx: Context, data: unknown): void {
	ctx.print(data, () => JSON.stringify(data, null, 2));
}

// ── playlists ─────────────────────────────────────────────────────────────────────────────────

export async function playlists(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'list|get|create|update|delete|add|remove|reorder|job');
	const api = await ctx.api();
	const fields = () => ({
		...opt('title', ctx.args.str('title')),
		...opt('description', ctx.args.str('description')),
		...opt('visibility', ctx.args.oneOf('visibility', ['public', 'unlisted', 'private'] as const)),
		...opt('sortMode', ctx.args.oneOf('sort', ['manual', 'auto'] as const)),
	});
	switch (action) {
		case 'list': {
			const q = ctx.args.str('search');
			ctx.args.done();
			const channel = await ctx.channel();
			const res = await api.call('get_PlaylistsList', { query: { channelId: channel.id, ...opt('q', q) } });
			ctx.print(res, () => table([ctx.t('col_id'), ctx.t('col_title')], res.data.map((p) => [p.id, p.title])));
			return;
		}
		case 'get': {
			const id = arg(ctx, 1, 'playlistId');
			ctx.args.done();
			show(ctx, await api.call('get_PlaylistFetch', { path: { id }, query: { includeVideos: 'true' } }));
			return;
		}
		case 'create': {
			const body = fields();
			ctx.args.done();
			if (!body.title) throw new UsageError('Missing --title');
			const channel = await ctx.channel();
			const res = await api.call('post_PlaylistCreate', { channelId: channel.id, body });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		case 'update': {
			const id = arg(ctx, 1, 'playlistId');
			const body = fields();
			ctx.args.done();
			if (!Object.keys(body).length) throw new UsageError('Nothing to change');
			ctx.print(await api.call('patch_PlaylistUpdate', { path: { id }, body }), () => ctx.t('done'));
			return;
		}
		case 'delete': {
			const id = arg(ctx, 1, 'playlistId');
			ctx.args.done();
			ctx.print(await api.call('delete_PlaylistDelete', { path: { id } }), () => ctx.t('done'));
			return;
		}
		case 'add':
		case 'remove':
		case 'reorder': {
			const id = arg(ctx, 1, 'playlistId');
			const videoIds = idList(ctx);
			ctx.args.done();
			const path = { id };
			const res =
				action === 'add'
					? videoIds.length === 1
						? await api.call('post_PlaylistAddVideo', { path, body: { videoId: videoIds[0]! } })
						: await api.call('post_PlaylistVideosBulkAdd', { path, body: { videoIds } })
					: action === 'remove'
						? await api.call('post_PlaylistVideosBulkRemove', { path, body: { videoIds } })
						: await api.call('put_PlaylistVideosReorder', { path, body: { videoIds } });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		case 'job': {
			const id = arg(ctx, 1, 'playlistId');
			const jobId = arg(ctx, 2, 'jobId');
			const retry = ctx.args.bool('retry');
			ctx.args.done();
			show(ctx, retry ? await api.call('post_PlaylistJobRetry', { path: { id, jobId } }) : await api.call('get_PlaylistJobFetch', { path: { id, jobId } }));
			return;
		}
		default:
			throw new UsageError(`Unknown playlists command ${action}`);
	}
}

// ── live ──────────────────────────────────────────────────────────────────────────────────────

/** The ingest with the stream key masked everywhere it appears. */
export function maskKey<T extends Record<string, unknown> | null>(ingest: T): T {
	if (!ingest || typeof ingest.streamKey !== 'string' || !ingest.streamKey) return ingest;
	const key = ingest.streamKey;
	const masked = `••••${key.slice(-4)}`;
	const hide = (v: unknown) => (typeof v === 'string' ? v.split(key).join(masked) : v);
	return { ...ingest, streamKey: masked, url: hide(ingest.url), ffmpegExample: hide(ingest.ffmpegExample) };
}

export async function live(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'list|get|create|update|ingest|start|end|delete|chat');
	if (action === 'chat') return chat(ctx);
	const api = await ctx.api();
	const fields = () => ({
		...opt('title', ctx.args.str('title')),
		...opt('description', ctx.args.str('description')),
		...opt('scheduledStartTime', ctx.args.str('at')),
		...opt('eventType', ctx.args.oneOf('event', ['jumuah', 'taraweeh', 'conference', 'halqa'] as const)),
		...(ctx.args.bool('private') ? { isPrivate: true } : {}),
		...(ctx.args.bool('no-chat') ? { allowChat: false } : {}),
	});
	const streamTitle = async (id: string) => {
		const s = (await api.call('get_LiveStreamGet', { path: { id } })).result.stream as { title?: string; status?: string };
		return { title: s.title ?? id, status: s.status };
	};
	switch (action) {
		case 'list': {
			const status = ctx.args.oneOf('status', ['scheduled', 'live', 'ended', 'cancelled'] as const);
			ctx.args.done();
			const channel = await ctx.channel();
			show(ctx, await api.call('get_LiveStreamsList', { query: { channelId: channel.id, ...opt('status', status) } }));
			return;
		}
		case 'get': {
			const id = arg(ctx, 1, 'streamId');
			ctx.args.done();
			show(ctx, await api.call('get_LiveStreamGet', { path: { id } }));
			return;
		}
		case 'create': {
			const body = fields();
			ctx.args.done();
			if (!body.title) throw new UsageError('Missing --title');
			const channel = await ctx.channel();
			show(ctx, await api.call('post_LiveStreamCreate', { channelId: channel.id, body: { ...body, title: body.title } }));
			return;
		}
		case 'update': {
			const id = arg(ctx, 1, 'streamId');
			const body = fields();
			ctx.args.done();
			ctx.print(await api.call('patch_LiveStreamUpdate', { path: { id }, body }), () => ctx.t('done'));
			return;
		}
		case 'ingest': {
			const id = arg(ctx, 1, 'streamId');
			const reveal = ctx.args.bool('reveal-key');
			ctx.args.done();
			const res = (await api.call('get_LiveStreamIngestGet', { path: { id } })) as { result?: { ingest?: Record<string, unknown> | null } };
			const ingest = res.result?.ingest ?? null;
			const shown = reveal ? ingest : maskKey(ingest);
			ctx.print({ streamId: id, ingest: shown }, () =>
				shown ? [`URL: ${String(shown.url ?? '')}`, `${ctx.t('stream_key')}: ${String(shown.streamKey ?? '')}`, ...(reveal ? [] : [ctx.t('stream_key_hidden', { id })])].join('\n') : ctx.t('done'),
			);
			return;
		}
		case 'start': {
			const id = arg(ctx, 1, 'streamId');
			ctx.args.done();
			ctx.print(await api.call('post_LiveStreamStart', { path: { id } }), () => ctx.t('done'));
			return;
		}
		case 'end':
		case 'delete': {
			const id = arg(ctx, 1, 'streamId');
			ctx.args.done();
			const { title, status } = await streamTitle(id);
			if (action === 'end' || status === 'live') await ctx.confirm(agentCopy('confirm_end_live', ctx.lang, { title }));
			const res = action === 'end' ? await api.call('post_LiveStreamEnd', { path: { id } }) : await api.call('delete_LiveStreamDelete', { path: { id } });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		default:
			throw new UsageError(`Unknown live command ${action}`);
	}
}

/** aun live chat list|held|post|remove|restore|pin|unpin|block <streamId> [messageId] */
async function chat(ctx: Context): Promise<void> {
	const step = arg(ctx, 1, 'list|held|post|remove|restore|pin|unpin|block|settings');
	const id = arg(ctx, 2, 'streamId');
	const api = await ctx.api();
	const path = { id };
	switch (step) {
		case 'list':
		case 'held':
			ctx.args.done();
			show(ctx, step === 'list' ? await api.call('get_LiveChatList', { path, query: {} }) : await api.call('get_LiveChatHeld', { path }));
			return;
		case 'post': {
			const text = ctx.args.str('text');
			ctx.args.done();
			if (!text) throw new UsageError('Missing --text');
			ctx.print(await api.call('post_LiveChatPost', { path, body: { text } }), () => ctx.t('done'));
			return;
		}
		case 'remove':
		case 'restore':
		case 'pin':
		case 'unpin':
		case 'block': {
			const messageId = arg(ctx, 3, 'messageId');
			ctx.args.done();
			const action = step === 'block' ? 'block_author' : step;
			ctx.print(await api.call('post_LiveChatModerate', { path: { id, messageId }, body: { action } }), () => ctx.t('done'));
			return;
		}
		case 'settings': {
			const slow = ctx.args.int('slow-mode', 0, 60);
			if (slow !== undefined && ![0, 5, 10, 30, 60].includes(slow)) throw new UsageError('--slow-mode must be 0, 5, 10, 30 or 60');
			const body = {
				...(ctx.args.bool('on') ? { allowChat: true } : {}),
				...(ctx.args.bool('off') ? { allowChat: false } : {}),
				...opt('slowModeSeconds', slow as 0 | 5 | 10 | 30 | 60 | undefined),
				...opt('aiHold', ctx.args.oneOf('hold', ['none', 'basic', 'strict'] as const)),
			};
			ctx.args.done();
			ctx.print(await api.call('patch_LiveChatSettingsUpdate', { path, body }), () => ctx.t('done'));
			return;
		}
		default:
			throw new UsageError(`Unknown chat command ${step}`);
	}
}

// ── comments ──────────────────────────────────────────────────────────────────────────────────

const ONE = ['approve', 'hold', 'restore', 'pin', 'unpin', 'heart', 'unheart', 'delete'] as const;

export async function comments(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'inbox|list|reply|edit|approve|hold|restore|pin|heart|delete|bulk|blocks|block|unblock');
	const api = await ctx.api();
	if ((ONE as readonly string[]).includes(action)) {
		const id = arg(ctx, 1, 'videoId');
		const cid = arg(ctx, 2, 'commentId');
		// The waiting text that was read (`textVersion` in the held tab): one its writer changed since is not published
		const textVersion = action === 'approve' ? ctx.args.str('text-version') : undefined;
		ctx.args.done();
		const path = { id, cid };
		const res =
			action === 'approve'
				? await api.call('post_CommentApprove', { path, query: { ...opt('textVersion', textVersion) } })
				: action === 'hold'
					? await api.call('post_CommentHold', { path })
					: action === 'restore'
						? await api.call('post_CommentRestore', { path })
						: action === 'delete'
							? await api.call('delete_CommentDelete', { path })
							: action === 'pin' || action === 'unpin'
								? await api.call('post_CommentPin', { path, body: { pinned: action === 'pin' } })
								: await api.call('post_CommentHeart', { path, body: { hearted: action === 'heart' } });
		ctx.print(res, () => ctx.t('done'));
		return;
	}
	switch (action) {
		case 'inbox': {
			const tab = ctx.args.oneOf('tab', ['inbox', 'held', 'removed'] as const);
			const q = ctx.args.str('search');
			ctx.args.done();
			const channel = await ctx.channel();
			show(ctx, await api.call('get_ChannelCommentsList', { path: { id: channel.id }, query: { ...opt('tab', tab), ...opt('q', q) } }));
			return;
		}
		case 'list': {
			const id = arg(ctx, 1, 'videoId');
			ctx.args.done();
			show(ctx, await api.call('get_CommentList', { path: { id }, query: {} }));
			return;
		}
		case 'reply':
		case 'edit': {
			const id = arg(ctx, 1, 'videoId');
			const cid = ctx.args.positionals[2];
			const text = ctx.args.str('text');
			ctx.args.done();
			if (!text) throw new UsageError('Missing --text');
			if (action === 'edit') {
				if (!cid) throw new UsageError('Missing <commentId>');
				ctx.print(await api.call('put_CommentUpdate', { path: { id, cid }, body: { text } }), () => ctx.t('done'));
				return;
			}
			const channel = await ctx.channel();
			ctx.print(await api.call('post_CommentCreate', { path: { id }, channelId: channel.id, body: { text, ...opt('parentCommentId', cid) } }), () => ctx.t('done'));
			return;
		}
		case 'bulk': {
			const what = ctx.args.oneOf('action', ['approve', 'remove', 'restore', 'hold', 'pin', 'unpin', 'heart', 'unheart', 'discard_edit'] as const);
			const items = idList(ctx, 'items').map((item) => {
				const [kind, targetId, commentId, textVersion] = item.split(':');
				if ((kind !== 'video' && kind !== 'post') || !targetId || !commentId) throw new UsageError('--items takes video:<videoId>:<commentId> or post:<postId>:<commentId>, comma-separated (with :<textVersion> after it: only that text)');
				return { kind: kind as 'video' | 'post', targetId, commentId, ...opt('textVersion', textVersion) };
			});
			ctx.args.done();
			if (!what) throw new UsageError('Missing --action');
			const channel = await ctx.channel();
			show(ctx, await api.call('post_ChannelCommentsBulk', { path: { id: channel.id }, body: { action: what, items } }));
			return;
		}
		case 'blocks': {
			ctx.args.done();
			const channel = await ctx.channel();
			show(ctx, await api.call('get_ChannelBlocksList', { path: { id: channel.id } }));
			return;
		}
		case 'block':
		case 'unblock': {
			const userId = arg(ctx, 1, 'userId');
			ctx.args.done();
			const channel = await ctx.channel();
			const res = action === 'block' ? await api.call('post_ChannelBlockAdd', { path: { id: channel.id }, body: { userId } }) : await api.call('delete_ChannelBlockRemove', { path: { id: channel.id, userId } });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		default:
			throw new UsageError(`Unknown comments command ${action}`);
	}
}
