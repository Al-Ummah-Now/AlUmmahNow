/**
 * Group E, part 2 on the command line (wiki AUN-AGENTS §5.2): community posts and Scholar Cards,
 * analytics, the YouTube import, social auto-post and the channel's scholar site.
 *
 * - Connecting Google or a social network prints the sign-in link; the person opens it and
 *   finishes in Studio.
 * - Webhook signing secrets are hidden unless --reveal-secret (AGT-D11).
 * - Site settings and pages change only at the version read: --etag from `get` (If-Match).
 */
import { randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { isApiClientError } from '@al-ummah/api-client';
import { agentCopy, COMMUNITY_UPLOAD_LIMITS, SOCIAL_NETWORKS, SOCIAL_WEBHOOK_EVENTS } from '@al-ummah/shared-types';
import { UsageError } from '../args';
import { CliError, table, type Context } from '../context';

function arg(ctx: Context, index: number, what: string): string {
	const value = ctx.args.positionals[index];
	if (!value) throw new UsageError(`Missing <${what}>`);
	return value;
}

const opt = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> => (value === undefined || value === '' ? {} : ({ [key]: value } as Record<K, V>));

function show(ctx: Context, data: unknown): void {
	ctx.print(data, () => JSON.stringify(data, null, 2));
}

function csvList(ctx: Context, name: string): string[] | undefined {
	const raw = ctx.args.str(name);
	if (raw === undefined) return undefined;
	const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
	if (!list.length) throw new UsageError(`--${name} needs at least one value`);
	return list;
}

async function readJson(ctx: Context, file: string): Promise<Record<string, unknown>> {
	const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
		throw new CliError(1, ctx.t('file_unreadable', { file, reason: error.code ?? 'error' }));
	});
	try {
		const value = JSON.parse(text) as unknown;
		if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch {
		// reported below
	}
	throw new CliError(2, ctx.t('json_not_object', { file }));
}

const IMAGE_TYPES: Readonly<Record<string, string>> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };

async function mediaBlob(ctx: Context, file: string, maxBytes: number, only?: string): Promise<Blob> {
	const type = IMAGE_TYPES[extname(file).toLowerCase()];
	const info = await stat(file).catch(() => null);
	if (!info?.isFile()) throw new CliError(1, ctx.t('file_unreadable', { file, reason: 'ENOENT' }));
	if (!type || (only && type !== only) || info.size > maxBytes) throw new CliError(2, ctx.t('post_media_bad', { file, mb: Math.round(maxBytes / (1024 * 1024)) }));
	return new Blob([new Uint8Array(await readFile(file)) as BlobPart], { type });
}

// ── posts ──────────────────────────────────────────────────────────────────────────────────────

export async function posts(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'list|get|create|update|delete');
	const api = await ctx.api();
	const channelId = (await ctx.channel()).id;
	const common = () => ({
		...opt('content', ctx.args.str('text')),
		...opt('title', ctx.args.str('title')),
		...opt('locale', ctx.args.oneOf('locale', ['en', 'ar'] as const)),
		...opt('visibility', ctx.args.oneOf('visibility', ['public', 'subscribers', 'members'] as const)),
		...opt('scheduledAt', ctx.args.str('at')),
	});
	switch (action) {
		case 'list': {
			const type = ctx.args.oneOf('type', ['text', 'image', 'poll', 'quiz', 'video', 'gif', 'article', 'cards', 'link'] as const);
			const status = ctx.args.oneOf('status', ['published', 'scheduled', 'draft', 'deleted'] as const);
			const page = ctx.args.int('page', 1, 10_000);
			ctx.args.done();
			show(ctx, await api.call('get_ListCommunityPosts', { path: { channelId }, query: { ...opt('type', type), ...opt('status', status), ...opt('page', page) } }));
			return;
		}
		case 'get': {
			const postId = arg(ctx, 1, 'postId');
			ctx.args.done();
			show(ctx, await api.call('get_GetCommunityPost', { path: { channelId, postId } }));
			return;
		}
		case 'create': {
			const fields = common();
			const images = csvList(ctx, 'images');
			const gifFile = ctx.args.str('gif');
			const videoId = ctx.args.str('video');
			const link = ctx.args.str('link');
			const question = ctx.args.str('question');
			const options = csvList(ctx, 'options');
			ctx.args.done();
			const headers = { channelId };
			let body: Record<string, unknown>;
			if (images) {
				const form = new FormData();
				for (const file of images.slice(0, 10)) form.append('images', await mediaBlob(ctx, file, COMMUNITY_UPLOAD_LIMITS.imageBytes), basename(file));
				const up = await api.call('post_UploadCommunityPostImages', { channelId, headers, body: form });
				body = { ...fields, type: 'image', images: up.images };
			} else if (gifFile) {
				const form = new FormData();
				form.set('gif', await mediaBlob(ctx, gifFile, COMMUNITY_UPLOAD_LIMITS.gifBytes, 'image/gif'), basename(gifFile));
				const up = (await api.call('post_UploadCommunityPostGif', { channelId, headers, body: form })) as { gif?: Record<string, unknown> };
				body = { ...fields, type: 'gif', gif: up.gif };
			} else if (videoId) {
				body = { ...fields, type: 'video', videoId };
			} else if (link) {
				const preview = await api.call('post_CommunityLinkPreview', { channelId, headers, body: { url: link } });
				body = { ...fields, type: 'link', link: preview.preview ?? { url: link } };
			} else if (question) {
				if (!options || options.length < 2) throw new UsageError('A poll needs --options <a,b,…> (two or more)');
				body = { ...fields, type: 'poll', poll: { question, options: options.map((text) => ({ text })) } };
			} else {
				if (!fields.content) throw new UsageError('Missing --text (or --images, --gif, --video, --link, --question)');
				body = { ...fields, type: 'text' };
			}
			const res = await api.call('post_CreateCommunityPost', { path: { channelId }, channelId, headers, body: body as never });
			ctx.print(res, () => ctx.t('post_created'));
			return;
		}
		case 'update': {
			const postId = arg(ctx, 1, 'postId');
			const pinned = ctx.args.oneOf('pinned', ['on', 'off'] as const);
			const body = { ...common(), ...(pinned ? { pinned: pinned === 'on' } : {}) };
			ctx.args.done();
			if (!Object.keys(body).length) throw new UsageError('Nothing to change');
			ctx.print(await api.call('put_UpdateCommunityPost', { path: { channelId, postId }, channelId, headers: { channelId }, body: body as never }), () => ctx.t('done'));
			return;
		}
		case 'delete': {
			const postId = arg(ctx, 1, 'postId');
			ctx.args.done();
			await ctx.confirm(agentCopy('confirm_post_delete', ctx.lang));
			ctx.print(await api.call('delete_DeleteCommunityPost', { path: { channelId, postId }, channelId, headers: { channelId } }), () => ctx.t('done'));
			return;
		}
		default:
			throw new UsageError(`Unknown posts command ${action}`);
	}
}

// ── cards ──────────────────────────────────────────────────────────────────────────────────────

export async function cards(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'available|preview|publish|status');
	const api = await ctx.api();
	const channelId = (await ctx.channel()).id;
	if (action === 'available') {
		ctx.args.done();
		show(ctx, await api.call('get_CardAvailability', { path: { channelId } }));
		return;
	}
	if (action === 'status') {
		const jobId = arg(ctx, 1, 'jobId');
		ctx.args.done();
		show(ctx, await api.call('get_CardPublishStatus', { path: { channelId, jobId } }));
		return;
	}
	if (action !== 'preview' && action !== 'publish') throw new UsageError(`Unknown cards command ${action}`);
	const quran = ctx.args.str('quran');
	const qaf = ctx.args.str('qaf');
	const message = ctx.args.str('message');
	const template = ctx.args.oneOf('template', ['fawanees', 'folio', 'editorial'] as const) ?? 'fawanees';
	const palette = ctx.args.int('palette', 0, 20) ?? 0;
	const format = ctx.args.oneOf('format', ['square', 'portrait'] as const) ?? 'square';
	const locale = ctx.args.oneOf('locale', ['en', 'ar'] as const) ?? ctx.lang;
	ctx.args.done();
	let source: { kind: 'quran'; surah: number; ayah: number } | { kind: 'qaf'; passageId: string } | { kind: 'message'; text: string };
	if (quran) {
		const m = /^(\d{1,3}):(\d{1,3})$/.exec(quran);
		if (!m) throw new UsageError('--quran takes surah:ayah, e.g. 2:255');
		source = { kind: 'quran', surah: Number(m[1]), ayah: Number(m[2]) };
	} else if (qaf) source = { kind: 'qaf', passageId: qaf };
	else if (message) source = { kind: 'message', text: message };
	else throw new UsageError('Give one of --quran <surah:ayah>, --qaf <passageId> or --message <text>');
	const body = { id: randomUUID(), source, design: { template, palette, format }, locale };
	if (action === 'preview') {
		show(ctx, await api.call('post_CardPreview', { path: { channelId }, body }));
		return;
	}
	const job = await api.call('post_PublishCard', { path: { channelId }, body });
	ctx.print(job, () => ctx.t('card_job_started', { id: String((job as { id?: string }).id ?? '') }));
}

// ── analytics ──────────────────────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>;

/** The rows to show: the first list of objects in the answer, else its plain fields as one row. */
export function rowsOf(data: unknown): Row[] {
	const seen = new Set<unknown>();
	const find = (v: unknown, depth: number): Row[] | null => {
		if (!v || typeof v !== 'object' || seen.has(v) || depth > 4) return null;
		seen.add(v);
		if (Array.isArray(v)) return v.length && v.every((x) => x && typeof x === 'object' && !Array.isArray(x)) ? (v as Row[]) : null;
		for (const child of Object.values(v)) {
			const hit = find(child, depth + 1);
			if (hit) return hit;
		}
		return null;
	};
	const list = find(data, 0);
	if (list) return list;
	const flat = (v: unknown): Row => {
		if (!v || typeof v !== 'object') return {};
		const out: Row = {};
		for (const [k, x] of Object.entries(v)) {
			if (x === null || ['string', 'number', 'boolean'].includes(typeof x)) out[k] = x;
			else if (typeof x === 'object' && !Array.isArray(x)) Object.assign(out, flat(x));
		}
		return out;
	};
	const one = flat(data);
	delete one.success;
	return Object.keys(one).length ? [one] : [];
}

const cell = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

export function toCsv(rows: Row[]): string {
	const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
	const esc = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
	return [columns.map(esc).join(','), ...rows.map((r) => columns.map((c) => esc(cell(r[c]))).join(','))].join('\n');
}

export async function analytics(ctx: Context): Promise<void> {
	const report = arg(ctx, 0, 'summary|metrics|channel|video|retention|top');
	const from = ctx.args.str('from');
	const to = ctx.args.str('to');
	const tz = ctx.args.str('tz');
	const format = ctx.args.oneOf('format', ['json', 'csv', 'table'] as const) ?? (ctx.json ? 'json' : 'table');
	const sort = report === 'top' ? ctx.args.oneOf('sort', ['views', 'watchTime', 'avgViewDuration'] as const) : undefined;
	const limit = ctx.args.int('limit', 1, 100);
	const videoId = report === 'video' || report === 'retention' ? arg(ctx, 1, 'videoId') : undefined;
	for (const d of [from, to]) if (d !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new UsageError('--from and --to take YYYY-MM-DD');
	ctx.args.done();
	const api = await ctx.api();
	const range = { ...opt('dateFrom', from), ...opt('dateTo', to), ...opt('tz', tz) };
	const channelId = async () => (await ctx.channel()).id;
	let data: unknown;
	switch (report) {
		case 'summary':
			data = await api.call('get_AnalyticsSummaryGet', { query: { ...range, channelId: await channelId() } });
			break;
		case 'metrics':
			data = await api.call('get_AnalyticsMetricsGet', { query: { ...range, channelId: await channelId(), ...opt('limit', limit) } });
			break;
		case 'channel':
			data = await api.call('get_AnalyticsChannelGet', { path: { channelId: await channelId() }, query: range });
			break;
		case 'video':
			data = await api.call('get_AnalyticsVideoGet', { path: { videoId: videoId! }, query: range });
			break;
		case 'retention':
			data = await api.call('get_AnalyticsRetentionGet', { path: { videoId: videoId! }, query: range });
			break;
		case 'top':
			data = await api.call('get_ChannelTopContent', { path: { id: await channelId() }, query: { ...range, ...opt('sort', sort), ...opt('limit', limit) } });
			break;
		default:
			throw new UsageError(`Unknown analytics report ${report}`);
	}
	if (format === 'json') {
		ctx.io.out(JSON.stringify(data, null, 2));
		return;
	}
	const rows = rowsOf(data);
	if (format === 'csv') {
		ctx.io.out(toCsv(rows));
		return;
	}
	if (!rows.length) {
		ctx.io.out(ctx.t('no_data'));
		return;
	}
	const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
	ctx.io.out(table(columns, rows.map((r) => columns.map((c) => cell(r[c])))));
}

// ── import youtube ─────────────────────────────────────────────────────────────────────────────

export async function importYoutube(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'available|status|connect|get|select|start|cancel|retry|link-back');
	const api = await ctx.api();
	const loose = (v: unknown) => (v ?? {}) as Record<string, unknown>;
	const importId = () => arg(ctx, 1, 'importId');
	switch (action) {
		case 'available':
			ctx.args.done();
			show(ctx, await api.call('get_YoutubeImportAvailable'));
			return;
		case 'status': {
			ctx.args.done();
			show(ctx, await api.call('get_YoutubeImportStatus', { query: { channelId: (await ctx.channel()).id } }));
			return;
		}
		case 'connect': {
			const captions = ctx.args.bool('captions');
			ctx.args.done();
			const channelId = (await ctx.channel()).id;
			const res = loose(await api.call('post_YoutubeImportOAuthStart', { body: { channelId, locale: ctx.lang, ...(captions ? { captions: true } : {}) } }));
			const url = typeof res.url === 'string' ? res.url : '';
			ctx.print({ url }, () => ctx.t('open_link', { label: 'YouTube', url }));
			return;
		}
		case 'get': {
			const id = importId();
			ctx.args.done();
			show(ctx, await api.call('get_YoutubeImportGet', { path: { importId: id } }));
			return;
		}
		case 'select': {
			const id = importId();
			const itemIds = csvList(ctx, 'items');
			const playlistIds = csvList(ctx, 'playlists');
			const visibilityMode = ctx.args.oneOf('visibility', ['keep', 'private'] as const);
			ctx.args.done();
			if (!itemIds) throw new UsageError('Missing --items <id,id,…>');
			show(ctx, await api.call('put_YoutubeImportSelection', { path: { importId: id }, body: { itemIds, ...opt('playlistIds', playlistIds), ...opt('visibilityMode', visibilityMode) } }));
			return;
		}
		case 'start': {
			const id = importId();
			ctx.args.done();
			show(ctx, await api.call('post_YoutubeImportStart', { path: { importId: id } }));
			return;
		}
		case 'cancel': {
			const id = importId();
			ctx.args.done();
			await ctx.confirm(agentCopy('confirm_import_cancel', ctx.lang));
			ctx.print(await api.call('post_YoutubeImportCancel', { path: { importId: id } }), () => ctx.t('done'));
			return;
		}
		case 'retry': {
			const id = importId();
			const itemId = arg(ctx, 2, 'itemId');
			ctx.args.done();
			ctx.print(await api.call('post_YoutubeImportRetryItem', { path: { importId: id, itemId } }), () => ctx.t('done'));
			return;
		}
		case 'link-back': {
			const id = importId();
			const out = ctx.args.str('out');
			ctx.args.done();
			const csv = (await api.call('get_YoutubeImportLinkBack', { path: { importId: id } })) as unknown;
			const text = typeof csv === 'string' ? csv : '';
			if (!out) {
				ctx.io.out(text);
				return;
			}
			await writeFile(out, text, 'utf8');
			if (!ctx.json) ctx.io.err(ctx.t('saved_to', { file: out }));
			return;
		}
		default:
			throw new UsageError(`Unknown import command ${action}`);
	}
}

// ── social ─────────────────────────────────────────────────────────────────────────────────────

export function maskSecret(secret: string): string {
	return `${secret.startsWith('whsec_') ? 'whsec_' : ''}••••${secret.slice(-4)}`;
}

const NETWORK_LABELS: Readonly<Record<string, string>> = { x: 'X', telegram: 'Telegram', bluesky: 'Bluesky', mastodon: 'Mastodon' };

export async function social(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'overview|connect|telegram|account|disconnect|deliveries|retry|webhooks|share-kit');
	const api = await ctx.api();
	const channelId = (await ctx.channel()).id;
	switch (action) {
		case 'overview': {
			ctx.args.done();
			const res = await api.call('get_SocialOverview', { path: { channelId } });
			ctx.print(res, () =>
				res.accounts.length
					? table([ctx.t('col_id'), ctx.t('col_network'), ctx.t('col_handle'), ctx.t('col_status')], res.accounts.map((a) => [a.id, NETWORK_LABELS[a.network] ?? a.network, a.handle, a.status]))
					: ctx.t('no_social_accounts'),
			);
			return;
		}
		case 'connect': {
			const network = arg(ctx, 1, SOCIAL_NETWORKS.join('|'));
			if (!(SOCIAL_NETWORKS as readonly string[]).includes(network)) throw new UsageError(`Unknown network ${network}`);
			const handle = ctx.args.str('handle');
			const instance = ctx.args.str('instance');
			const language = ctx.args.oneOf('language', ['en', 'ar'] as const) ?? ctx.lang;
			ctx.args.done();
			const res = await api.call('post_SocialConnect', { path: { channelId }, body: { network: network as (typeof SOCIAL_NETWORKS)[number], language, returnLang: ctx.lang, ...opt('handle', handle), ...opt('instance', instance) } });
			if (res.kind === 'telegram') ctx.print(res, () => ctx.t('telegram_code', { code: res.code, bot: res.botUsername }));
			else ctx.print({ url: res.authorizeUrl }, () => ctx.t('open_link', { label: NETWORK_LABELS[network] ?? network, url: res.authorizeUrl }));
			return;
		}
		case 'telegram': {
			const code = arg(ctx, 1, 'code');
			ctx.args.done();
			show(ctx, await api.call('get_SocialTelegramPending', { path: { channelId, code } }));
			return;
		}
		case 'account': {
			const accountId = arg(ctx, 1, 'accountId');
			const language = ctx.args.oneOf('language', ['en', 'ar'] as const);
			ctx.args.done();
			if (!language) throw new UsageError('Missing --language en|ar');
			ctx.print(await api.call('patch_SocialAccount', { path: { channelId, accountId }, body: { language } }), () => ctx.t('done'));
			return;
		}
		case 'disconnect': {
			const accountId = arg(ctx, 1, 'accountId');
			ctx.args.done();
			const account = (await api.call('get_SocialOverview', { path: { channelId } })).accounts.find((a) => a.id === accountId);
			await ctx.confirm(agentCopy('confirm_social_disconnect', ctx.lang, { network: account ? (NETWORK_LABELS[account.network] ?? account.network) : '', account: account?.handle || accountId }));
			ctx.print(await api.call('delete_SocialAccount', { path: { channelId, accountId } }), () => ctx.t('done'));
			return;
		}
		case 'deliveries':
			ctx.args.done();
			show(ctx, await api.call('get_SocialDeliveries', { path: { channelId } }));
			return;
		case 'retry': {
			const id = arg(ctx, 1, 'deliveryId');
			const format = ctx.args.oneOf('format', ['video', 'link'] as const);
			ctx.args.done();
			ctx.print(await api.call('post_SocialDeliveryRetry', { path: { channelId, id }, body: { ...opt('format', format) } }), () => ctx.t('done'));
			return;
		}
		case 'share-kit': {
			const videoId = arg(ctx, 1, 'videoId');
			const clip = ctx.args.str('clip');
			ctx.args.done();
			show(ctx, await api.call('get_SocialShareKit', { path: { channelId, videoId }, query: { ...opt('clip', clip) } }));
			return;
		}
		case 'webhooks':
			return webhooks(ctx, channelId);
		default:
			throw new UsageError(`Unknown social command ${action}`);
	}
}

async function webhooks(ctx: Context, channelId: string): Promise<void> {
	const step = arg(ctx, 1, 'list|add|update|delete|test|rotate|deliveries');
	const api = await ctx.api();
	const reveal = step === 'add' || step === 'rotate' ? ctx.args.bool('reveal-secret') : false;
	const secretOut = (secret: string) => (reveal ? secret : maskSecret(secret));
	const hostOf = async (id: string) => {
		const hook = ((await api.call('get_SocialOverview', { path: { channelId } })).webhooks ?? []).find((w) => w.id === id);
		return hook ? new URL(hook.url).host : id;
	};
	const events = () => {
		const list = csvList(ctx, 'events');
		if (list?.some((e) => !(SOCIAL_WEBHOOK_EVENTS as readonly string[]).includes(e))) throw new UsageError(`--events takes ${SOCIAL_WEBHOOK_EVENTS.join(', ')}`);
		return list as (typeof SOCIAL_WEBHOOK_EVENTS)[number][] | undefined;
	};
	switch (step) {
		case 'list': {
			ctx.args.done();
			const hooks = (await api.call('get_SocialOverview', { path: { channelId } })).webhooks ?? [];
			ctx.print(hooks, () => (hooks.length ? table([ctx.t('col_id'), 'URL', ctx.t('col_status')], hooks.map((w) => [w.id, w.url, w.enabled ? 'on' : 'off'])) : ctx.t('no_webhooks')));
			return;
		}
		case 'add': {
			const url = ctx.args.str('url');
			const list = events();
			ctx.args.done();
			if (!url || !list) throw new UsageError('Missing --url <https://…> and --events <a,b>');
			const res = await api.call('post_SocialWebhookCreate', { path: { channelId }, body: { url, events: list } });
			const out = { webhook: res.webhook, secret: secretOut(res.secret) };
			ctx.print(out, () => `${ctx.t('webhook_secret', { secret: out.secret })}${reveal ? '' : `\n${ctx.t('webhook_secret_hidden', { id: res.webhook.id })}`}`);
			return;
		}
		case 'update': {
			const id = arg(ctx, 2, 'webhookId');
			const on = ctx.args.bool('on');
			const off = ctx.args.bool('off');
			const list = events();
			ctx.args.done();
			const body = { ...(on || off ? { enabled: on } : {}), ...opt('events', list) };
			if (!Object.keys(body).length) throw new UsageError('Nothing to change: --on, --off or --events');
			ctx.print(await api.call('patch_SocialWebhook', { path: { channelId, id }, body }), () => ctx.t('done'));
			return;
		}
		case 'delete': {
			const id = arg(ctx, 2, 'webhookId');
			ctx.args.done();
			await ctx.confirm(agentCopy('confirm_webhook_delete', ctx.lang, { host: await hostOf(id) }));
			ctx.print(await api.call('delete_SocialWebhook', { path: { channelId, id } }), () => ctx.t('done'));
			return;
		}
		case 'test': {
			const id = arg(ctx, 2, 'webhookId');
			ctx.args.done();
			show(ctx, await api.call('post_SocialWebhookTest', { path: { channelId, id } }));
			return;
		}
		case 'rotate': {
			const id = arg(ctx, 2, 'webhookId');
			ctx.args.done();
			await ctx.confirm(agentCopy('confirm_webhook_rotate', ctx.lang, { host: await hostOf(id) }));
			const res = await api.call('post_SocialWebhookSecret', { path: { channelId, id } });
			const out = { webhookId: id, secret: secretOut(res.secret) };
			ctx.print(out, () => `${ctx.t('webhook_secret', { secret: out.secret })}${reveal ? '' : `\n${ctx.t('webhook_secret_hidden', { id })}`}`);
			return;
		}
		case 'deliveries': {
			const id = arg(ctx, 2, 'webhookId');
			ctx.args.done();
			show(ctx, await api.call('get_SocialWebhookDeliveries', { path: { channelId, id } }));
			return;
		}
		default:
			throw new UsageError(`Unknown webhooks command ${step}`);
	}
}

// ── sites ──────────────────────────────────────────────────────────────────────────────────────

async function atVersion<T>(ctx: Context, call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (error) {
		if (isApiClientError(error) && error.status === 412) throw new CliError(1, ctx.t('site_changed'));
		throw error;
	}
}

export async function sites(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'get|update|preview|pages|page');
	const api = await ctx.api();
	const channelId = (await ctx.channel()).id;
	switch (action) {
		case 'get': {
			ctx.args.done();
			const res = await api.call('get_SiteGet', { path: { channelId } });
			ctx.print(res, () => `${JSON.stringify(res.site, null, 2)}\netag: ${res.etag}`);
			return;
		}
		case 'update': {
			const file = ctx.args.str('file');
			const etag = ctx.args.str('etag');
			ctx.args.done();
			if (!file || !etag) throw new UsageError('Missing --file <settings.json> and --etag <etag from: aun sites get>');
			const body = await readJson(ctx, file);
			const res = await atVersion(ctx, () => api.call('put_SiteUpdate', { path: { channelId }, headers: { 'If-Match': etag }, body: body as never }));
			ctx.print(res, () => ctx.t('site_saved', { etag: res.etag }));
			return;
		}
		case 'preview': {
			const file = ctx.args.str('file');
			ctx.args.done();
			const body = file ? await readJson(ctx, file) : {};
			const res = await api.call('post_SitePreview', { path: { channelId }, body: body as never });
			ctx.print(res, () => res.url);
			return;
		}
		case 'pages': {
			ctx.args.done();
			const res = await api.call('get_SitePages', { path: { channelId } });
			ctx.print(res, () => table([ctx.t('col_id'), 'slug', ctx.t('col_title'), ctx.t('col_status')], res.pages.map((p) => [p.id, p.slug, p.title[ctx.lang] ?? p.title.en ?? p.title.ar ?? '', p.status])));
			return;
		}
		case 'page':
			return page(ctx, channelId);
		default:
			throw new UsageError(`Unknown sites command ${action}`);
	}
}

async function page(ctx: Context, channelId: string): Promise<void> {
	const step = arg(ctx, 1, 'get|create|update|restore|delete');
	const api = await ctx.api();
	switch (step) {
		case 'get': {
			const pageId = arg(ctx, 2, 'pageId');
			ctx.args.done();
			const res = await api.call('get_SitePage', { path: { channelId, pageId } });
			ctx.print(res, () => `${JSON.stringify(res.page, null, 2)}\netag: ${res.etag}`);
			return;
		}
		case 'create': {
			const file = ctx.args.str('file');
			ctx.args.done();
			if (!file) throw new UsageError('Missing --file <page.json>');
			const res = await api.call('post_SitePageCreate', { path: { channelId }, body: (await readJson(ctx, file)) as never });
			ctx.print(res, () => ctx.t('site_saved', { etag: res.etag }));
			return;
		}
		case 'update': {
			const pageId = arg(ctx, 2, 'pageId');
			const file = ctx.args.str('file');
			const etag = ctx.args.str('etag');
			ctx.args.done();
			if (!file || !etag) throw new UsageError('Missing --file <page.json> and --etag <etag from: aun sites page get>');
			const body = await readJson(ctx, file);
			const res = await atVersion(ctx, () => api.call('put_SitePage', { path: { channelId, pageId }, headers: { 'If-Match': etag }, body: body as never }));
			ctx.print(res, () => ctx.t('site_saved', { etag: res.etag }));
			return;
		}
		case 'restore': {
			const pageId = arg(ctx, 2, 'pageId');
			const index = ctx.args.int('revision', 0, 100);
			ctx.args.done();
			if (index === undefined) throw new UsageError('Missing --revision <n>');
			ctx.print(await api.call('post_SitePageRestore', { path: { channelId, pageId }, body: { index } }), () => ctx.t('done'));
			return;
		}
		case 'delete': {
			const pageId = arg(ctx, 2, 'pageId');
			ctx.args.done();
			const current = await api.call('get_SitePage', { path: { channelId, pageId } });
			const title = current.page.title[ctx.lang] ?? current.page.title.en ?? current.page.title.ar ?? current.page.slug;
			await ctx.confirm(agentCopy('confirm_site_page_delete', ctx.lang, { title }));
			ctx.print(await api.call('delete_SitePage', { path: { channelId, pageId } }), () => ctx.t('done'));
			return;
		}
		default:
			throw new UsageError(`Unknown page command ${step}`);
	}
}
