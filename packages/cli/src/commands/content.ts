/**
 * Group C on the command line (wiki AUN-AGENTS §5.2): the channel's content, one video, edits,
 * chapters, audio tracks, publishing and scheduling, bulk actions, Trash, review and private notes.
 *
 * - Making a video public (update, publish, bulk) is confirmed (--yes skips the question).
 * - Moving one video to Trash is not confirmed (30 days to restore); several, and deleting all
 *   notes, are. There is no permanent delete (AGT-D10).
 */
import { randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { agentCopy, CHAPTER_TITLE_MAX, formatCountNoun, longerThan } from '@al-ummah/shared-types';
import { UsageError } from '../args';
import { CliError, table, type Context } from '../context';
import { fmtNumber } from '../copy';
import { readRange } from '../upload/tus';

const VISIBILITY = ['public', 'unlisted', 'private'] as const;
const LANGUAGES = ['en', 'ar', 'ur', 'fr'] as const;
const AUDIO_LANGUAGES = ['ar', 'en', 'ur', 'fr', 'id', 'tr', 'ms', 'bn', 'de', 'es'] as const;
const AUDIO_KINDS = ['original', 'dub', 'commentary', 'description'] as const;
const STATUSES = ['published', 'scheduled', 'drafts', 'processing', 'in_review', 'not_approved', 'failed'] as const;
const MAX_BULK = 50;
/** The audio upload route takes chunks of 10 MB at most (api-videos endpoints/audio/upload.ts). */
export const AUDIO_CHUNK_BYTES = 10 * 1024 * 1024;
const AUDIO_TYPES: Readonly<Record<string, string>> = {
	'.mp3': 'audio/mpeg',
	'.m4a': 'audio/mp4',
	'.aac': 'audio/aac',
	'.wav': 'audio/wav',
	'.flac': 'audio/flac',
	'.ogg': 'audio/ogg',
	'.opus': 'audio/opus',
};

function arg(ctx: Context, index: number, what: string): string {
	const value = ctx.args.positionals[index];
	if (!value) throw new UsageError(`Missing <${what}>`);
	return value;
}

/** Comma-separated ids (--ids a,b,c), 50 at most. */
function idsFlag(ctx: Context): string[] {
	const raw = ctx.args.str('ids');
	const ids = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
	if (!ids.length) throw new UsageError('Missing --ids <id,id,…>');
	if (ids.length > MAX_BULK) throw new UsageError(`At most ${MAX_BULK} videos at once`);
	return ids;
}

/** `90`, `1:30` or `1:02:03` → seconds. */
export function parseTime(text: string): number | null {
	if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(text.trim())) return null;
	return text
		.trim()
		.split(':')
		.reduce((total, part) => total * 60 + Number(part), 0);
}

function timeFlag(ctx: Context, name: string): number | undefined {
	const raw = ctx.args.str(name);
	if (raw === undefined) return undefined;
	const seconds = parseTime(raw);
	if (seconds === null) throw new UsageError(`--${name} must be a time such as 90, 1:30 or 1:02:03`);
	return seconds;
}

/** Channel only when the person named one; the API uses the video's own channel otherwise. */
async function namedChannel(ctx: Context): Promise<string | undefined> {
	return ctx.channelFlag ? (await ctx.channel()).id : undefined;
}

interface VideoState {
	title?: string;
	isDraft?: boolean;
	isPublic?: boolean;
	isUnlisted?: boolean;
	duration?: number;
}

async function videoState(ctx: Context, id: string, channelId: string | undefined): Promise<VideoState> {
	return (await (await ctx.api()).call('get_VideoFetch', { path: { id }, query: { for: 'edit' }, channelId })) as VideoState;
}

const isListedPublic = (v: VideoState) => v.isDraft !== true && v.isPublic !== false && v.isUnlisted !== true;

// ── videos list / get ─────────────────────────────────────────────────────────────────────────

export async function list(ctx: Context): Promise<void> {
	const summary = ctx.args.bool('summary');
	const trash = ctx.args.bool('trash');
	const query = {
		...optional('status', ctx.args.oneOf('status', STATUSES)),
		...optional('q', ctx.args.str('search')),
		...optional('visibility', ctx.args.oneOf('visibility', ['all', 'public', 'private'] as const)),
		...optional('type', ctx.args.oneOf('type', ['all', 'videos', 'shorts'] as const)),
		...optional('sort', ctx.args.oneOf('sort', ['newest', 'oldest', 'views', 'title'] as const)),
		...optional('limit', ctx.args.int('limit', 1, 100)),
		...optional('cursor', ctx.args.str('cursor')),
	};
	ctx.args.done();
	const channel = await ctx.channel();
	const api = await ctx.api();
	if (summary) {
		const res = await api.call('get_ChannelContentSummary', { path: { id: channel.id } });
		ctx.print({ channelId: channel.id, ...res.result }, () =>
			Object.entries(res.result.counts)
				.map(([status, count]) => `${status}: ${fmtNumber(count, ctx.lang)}`)
				.join('\n'),
		);
		return;
	}
	if (trash) {
		const res = await api.call('get_ChannelDeletedVideos', { path: { id: channel.id }, query: { ...optional('limit', query.limit), ...optional('cursor', query.cursor) } });
		const items = res.result.items;
		ctx.print({ channelId: channel.id, ...res.result }, () => table([ctx.t('col_id'), ctx.t('col_purge'), ctx.t('col_title')], items.map((v) => [v.id, v.purgeAfter.slice(0, 10), v.title])));
		return;
	}
	const res = await api.call('get_ChannelContentList', { path: { id: channel.id }, query });
	const items = res.result.items as { id?: string; title?: string; studioStatus?: string; isPublic?: boolean }[];
	ctx.print({ channelId: channel.id, ...res.result }, () =>
		[
			table(
				[ctx.t('col_id'), ctx.t('col_status'), ctx.t('col_title')],
				items.map((v) => [String(v.id ?? ''), String(v.studioStatus ?? ''), String(v.title ?? '')]),
			),
			...(res.result.cursor ? [ctx.t('more_with_cursor', { cursor: res.result.cursor })] : []),
		].join('\n'),
	);
}

function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
	return value === undefined || value === '' ? {} : ({ [key]: value } as Record<K, V>);
}

export async function get(ctx: Context): Promise<void> {
	const id = arg(ctx, 0, 'videoId');
	const withChapters = ctx.args.bool('chapters');
	const withRecitation = ctx.args.bool('recitation');
	const withSchedule = ctx.args.bool('schedule');
	ctx.args.done();
	const channelId = await namedChannel(ctx);
	const api = await ctx.api();
	const extra = <T>(on: boolean, load: () => Promise<T>) => (on ? load().catch(() => null) : Promise.resolve(undefined));
	const [video, chapters, recitation, schedule] = await Promise.all([
		api.call('get_VideoFetch', { path: { id }, query: { for: 'edit' }, channelId }),
		extra(withChapters, () => api.call('get_VideoChaptersGet', { path: { id }, channelId })),
		extra(withRecitation, () => api.call('get_VideoRecitationGet', { path: { videoId: id } })),
		extra(withSchedule, () => api.call('get_VideoScheduleFetch', { path: { id }, channelId })),
	]);
	const v = video as VideoState & { id?: string; studioStatus?: string; views?: number };
	ctx.print({ video, ...(chapters !== undefined ? { chapters } : {}), ...(recitation !== undefined ? { recitation } : {}), ...(schedule !== undefined ? { schedule } : {}) }, () =>
		[
			`${ctx.t('col_title')}: ${v.title ?? ''}`,
			`${ctx.t('col_id')}: ${id}`,
			`${ctx.t('col_status')}: ${v.studioStatus ?? ''}`,
			`${ctx.t('col_visibility')}: ${v.isDraft ? 'draft' : v.isUnlisted ? 'unlisted' : v.isPublic === false ? 'private' : 'public'}`,
			...(chapters ? [`${ctx.t('col_chapters')}: ${fmtNumber(((chapters as { chapters?: unknown[] }).chapters ?? []).length, ctx.lang)}`] : []),
		].join('\n'),
	);
}

// ── videos update ─────────────────────────────────────────────────────────────────────────────

export async function update(ctx: Context): Promise<void> {
	const id = arg(ctx, 0, 'videoId');
	const both = (en?: string, ar?: string) => (en || ar ? { ...(en ? { en } : {}), ...(ar ? { ar } : {}) } : undefined);
	const titleLocalized = both(ctx.args.str('title-en'), ctx.args.str('title-ar'));
	const descriptionLocalized = both(ctx.args.str('description-en'), ctx.args.str('description-ar'));
	const tags = ctx.args.str('tags');
	const category = ctx.args.str('category');
	const visibility = ctx.args.oneOf('visibility', VISIBILITY);
	const allow = ctx.args.bool('allow-downloads');
	const disallow = ctx.args.bool('no-allow-downloads');
	if (allow && disallow) throw new UsageError('Use --allow-downloads or --no-allow-downloads, not both');
	const body = {
		...optional('title', ctx.args.str('title')),
		...optional('description', ctx.args.str('description')),
		...optional('titleLocalized', titleLocalized),
		...optional('descriptionLocalized', descriptionLocalized),
		...optional('visibility', visibility),
		...(category !== undefined ? { category: category === '' || category === 'none' ? null : category } : {}),
		...(tags !== undefined ? { tags: tags.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
		...optional('language', ctx.args.oneOf('language', LANGUAGES)),
		...optional('commentSettings', ctx.args.oneOf('comments', ['on', 'held', 'off'] as const)),
		...optional('format', ctx.args.oneOf('format', ['short', 'video', 'auto'] as const)),
		...(allow || disallow ? { allowDownloads: allow } : {}),
	};
	const reciterEn = ctx.args.str('reciter-en');
	const reciterAr = ctx.args.str('reciter-ar');
	const riwayah = ctx.args.str('riwayah');
	const clearReciter = ctx.args.bool('no-reciter');
	ctx.args.done();
	const reciter = clearReciter ? null : reciterEn || reciterAr || riwayah ? { ...optional('nameLocalized', both(reciterEn, reciterAr)), ...optional('riwayah', riwayah) } : undefined;
	if (Object.keys(body).length === 0 && reciter === undefined) throw new UsageError('Nothing to change');
	const channelId = await namedChannel(ctx);
	if (visibility === 'public') {
		const current = await videoState(ctx, id, channelId);
		if (!isListedPublic(current)) await ctx.confirm(agentCopy('confirm_publish_now', ctx.lang, { title: current.title ?? id }));
	}
	const api = await ctx.api();
	const video = Object.keys(body).length ? await api.call('put_VideoUpdate', { path: { id }, channelId, idempotencyKey: randomUUID(), body: body as never }) : undefined;
	const recitation = reciter !== undefined ? await api.call('put_VideoRecitationMetadataPut', { path: { videoId: id }, body: { reciter } }) : undefined;
	ctx.print({ videoId: id, ...(video !== undefined ? { video } : {}), ...(recitation !== undefined ? { recitation } : {}) }, () => ctx.t('video_updated', { id }));
}

// ── videos chapters ───────────────────────────────────────────────────────────────────────────

/**
 * Chapters from text, one per line: `0:00 Opening`, `1:30 Second part`. Blank lines and lines
 * starting with # are skipped. Else the number of the first line that can't be read, or whose title is
 * over the cap (never cut).
 */
export function parseChapters(text: string): { start: number; title: string }[] | { badLine: number; tooLong?: true } {
	const out: { start: number; title: string }[] = [];
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!.trim();
		if (!line || line.startsWith('#')) continue;
		const m = /^(\S+)\s+(.+)$/.exec(line);
		const start = m ? parseTime(m[1]!) : null;
		if (!m || start === null) return { badLine: i + 1 };
		const title = m[2]!.trim();
		if (longerThan(title, CHAPTER_TITLE_MAX)) return { badLine: i + 1, tooLong: true };
		out.push({ start, title });
	}
	return out;
}

export async function chapters(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'get|set');
	const id = arg(ctx, 1, 'videoId');
	if (action === 'get') {
		ctx.args.done();
		const channelId = await namedChannel(ctx);
		const res = (await (await ctx.api()).call('get_VideoChaptersGet', { path: { id }, channelId })) as { chapters?: { startTime: number; title: string }[] };
		const list = res.chapters ?? [];
		ctx.print(res, () => (list.length ? list.map((c) => `${clock(c.startTime)} ${c.title}`).join('\n') : ctx.t('no_chapters')));
		return;
	}
	if (action !== 'set') throw new UsageError(`Unknown chapters command ${action}`);
	const file = ctx.args.str('file');
	const endFlag = timeFlag(ctx, 'end');
	ctx.args.done();
	if (!file) throw new UsageError('Missing --file <chapters.txt> (one "0:00 Title" per line)');
	const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
		throw new CliError(1, ctx.t('file_unreadable', { file, reason: error.code ?? String(error) }));
	});
	const parsed = parseChapters(text);
	if (!Array.isArray(parsed)) throw new CliError(2, ctx.t(parsed.tooLong ? 'chapters_title_too_long' : 'chapters_bad_line', { file, line: parsed.badLine, max: formatCountNoun(ctx.lang, CHAPTER_TITLE_MAX, 'character') }));
	if (!parsed.length) throw new CliError(2, ctx.t('chapters_bad_line', { file, line: 1 }));
	const channelId = await namedChannel(ctx);
	const end = endFlag ?? (await videoState(ctx, id, channelId)).duration;
	if (!end) throw new CliError(2, ctx.t('chapters_need_end'));
	const sorted = [...parsed].sort((a, b) => a.start - b.start);
	const body = {
		chapters: sorted.map((c, i) => ({ id: randomUUID(), startTime: c.start, endTime: i + 1 < sorted.length ? sorted[i + 1]!.start : end, title: c.title })),
	};
	const res = await (await ctx.api()).call('put_VideoChaptersUpdate', { path: { id }, channelId, body });
	ctx.print({ videoId: id, chapters: res }, () => ctx.t('chapters_set', { count: sorted.length, id }));
}

function clock(seconds: number): string {
	const s = Math.floor(seconds);
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const ss = String(s % 60).padStart(2, '0');
	return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// ── videos audio ──────────────────────────────────────────────────────────────────────────────

/** Sends an audio file in ≤ 10 MB chunks; a 409 says where the stored bytes end, and it goes on from there. */
async function sendAudio(ctx: Context, videoId: string, trackId: string, path: string, size: number): Promise<void> {
	const url = (offset: number) => `${ctx.envApi()}/api/videos/${encodeURIComponent(videoId)}/audio-tracks/${encodeURIComponent(trackId)}/upload?offset=${offset}`;
	let offset = 0;
	let conflicts = 0;
	while (offset < size) {
		const chunk = await readRange(path, offset, Math.min(AUDIO_CHUNK_BYTES, size - offset));
		const res = await ctx.io.fetch(url(offset), {
			method: 'PUT',
			headers: { ...(await ctx.authHeaders()), 'Content-Type': 'application/octet-stream', 'Content-Length': String(chunk.byteLength) },
			body: new Uint8Array(chunk) as Uint8Array<ArrayBuffer>,
		});
		if (res.status === 409 && conflicts < 3) {
			const stored = Number(res.headers.get('upload-offset'));
			if (!Number.isFinite(stored) || stored < 0) throw new CliError(1, ctx.t('upload_failed', { reason: `HTTP ${res.status}` }));
			conflicts++;
			offset = stored;
			continue;
		}
		if (!res.ok) {
			const body = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
			throw new CliError(1, ctx.t('upload_failed', { reason: body?.message ?? body?.error ?? `HTTP ${res.status}` }));
		}
		offset += chunk.byteLength;
		if (!ctx.json) ctx.io.err(ctx.t('upload_progress', { done: mb(offset, ctx), total: mb(size, ctx), pct: Math.floor((offset / size) * 100) }));
	}
}

const mb = (n: number, ctx: Context) => `${fmtNumber(Math.round(n / (1024 * 1024)), ctx.lang)} MB`;

async function audioFile(ctx: Context, path: string): Promise<{ size: number; type?: string; name: string }> {
	const info = await stat(path).catch(() => null);
	if (!info?.isFile()) throw new CliError(1, ctx.t('file_unreadable', { file: path, reason: 'ENOENT' }));
	return { size: info.size, type: AUDIO_TYPES[extname(path).toLowerCase()], name: basename(path) };
}

export async function audio(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'list|detect|add|update|retry|delete|upload');
	const videoId = arg(ctx, 1, 'videoId');
	const api = await ctx.api();
	switch (action) {
		case 'list':
		case 'detect': {
			ctx.args.done();
			const res = action === 'list' ? await api.call('get_AudioTracksList', { path: { videoId } }) : await api.call('post_AudioTracksDetect', { path: { videoId } });
			ctx.print(res, () => JSON.stringify(res, null, 2));
			return;
		}
		case 'add': {
			const language = ctx.args.oneOf('language', AUDIO_LANGUAGES);
			const kind = ctx.args.oneOf('kind', AUDIO_KINDS) ?? 'dub';
			const label = ctx.args.str('label');
			const isDefault = ctx.args.bool('default');
			const stream = ctx.args.int('stream', 0, 64);
			ctx.args.done();
			if (!language) throw new UsageError('Missing --language');
			const path = ctx.args.positionals[2];
			if ((stream === undefined) === (path === undefined)) throw new UsageError('Give an audio <file> or --stream <n> (from: aun videos audio detect)');
			const file = path ? await audioFile(ctx, path) : null;
			const source = file
				? ({ type: 'upload', bytes: file.size, fileName: file.name, ...optional('contentType', file.type) } as const)
				: ({ type: 'source_stream', streamIndex: stream! } as const);
			const created = (await api.call('post_AudioTrackCreate', { path: { videoId }, body: { language, kind, source, ...optional('label', label), ...(isDefault ? { isDefault: true } : {}) } })) as {
				track?: { id?: string };
				id?: string;
			};
			const trackId = created.track?.id ?? created.id;
			if (file && path) {
				if (!trackId) throw new CliError(1, ctx.t('upload_failed', { reason: 'no track id' }));
				await sendAudio(ctx, videoId, trackId, path, file.size);
				await api.call('post_AudioTrackComplete', { path: { videoId, trackId } });
			}
			ctx.print({ videoId, trackId: trackId ?? null, track: created }, () => ctx.t('audio_added', { id: trackId ?? '' }));
			return;
		}
		case 'upload': {
			const trackId = arg(ctx, 2, 'trackId');
			const path = arg(ctx, 3, 'file');
			ctx.args.done();
			const file = await audioFile(ctx, path);
			await sendAudio(ctx, videoId, trackId, path, file.size);
			const done = await api.call('post_AudioTrackComplete', { path: { videoId, trackId } });
			ctx.print({ videoId, trackId, track: done }, () => ctx.t('audio_added', { id: trackId }));
			return;
		}
		case 'update': {
			const trackId = arg(ctx, 2, 'trackId');
			const body = {
				...optional('language', ctx.args.oneOf('language', AUDIO_LANGUAGES)),
				...optional('kind', ctx.args.oneOf('kind', AUDIO_KINDS)),
				...optional('label', ctx.args.str('label')),
				...(ctx.args.bool('default') ? { isDefault: true as const } : {}),
			};
			ctx.args.done();
			const res = await api.call('patch_AudioTrackUpdate', { path: { videoId, trackId }, body });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		case 'retry':
		case 'delete': {
			const trackId = arg(ctx, 2, 'trackId');
			ctx.args.done();
			const res = action === 'retry' ? await api.call('post_AudioTrackRetry', { path: { videoId, trackId } }) : await api.call('delete_AudioTrackDelete', { path: { videoId, trackId } });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		default:
			throw new UsageError(`Unknown audio command ${action}`);
	}
}

// ── publishing ────────────────────────────────────────────────────────────────────────────────

export async function publish(ctx: Context): Promise<void> {
	const id = arg(ctx, 0, 'videoId');
	ctx.args.done();
	const channelId = await namedChannel(ctx);
	const current = await videoState(ctx, id, channelId);
	await ctx.confirm(agentCopy('confirm_publish_now', ctx.lang, { title: current.title ?? id }));
	const res = await (await ctx.api()).call('post_VideoSchedulePublishNow', { path: { id }, channelId });
	ctx.print({ videoId: id, published: res }, () => ctx.t('published', { id }));
}

function whenFlag(ctx: Context, name: string): string | undefined {
	const raw = ctx.args.str(name);
	if (raw === undefined) return undefined;
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(raw)) throw new UsageError(`--${name} must be ISO 8601 with a zone, e.g. 2026-12-10T09:00:00+03:00`);
	return raw;
}

export async function schedule(ctx: Context): Promise<void> {
	const first = ctx.args.positionals[0];
	if (first === 'list') {
		const status = ctx.args.oneOf('status', ['scheduled', 'publishing', 'published', 'failed', 'cancelled'] as const);
		const limit = ctx.args.int('limit', 1, 100);
		const cursor = ctx.args.str('cursor');
		ctx.args.done();
		const channelId = await namedChannel(ctx);
		const res = await (await ctx.api()).call('get_VideoScheduleList', { channelId, query: { ...optional('channelId', channelId), ...optional('status', status), ...optional('limit', limit), ...optional('cursor', cursor) } });
		ctx.print(res, () => JSON.stringify(res, null, 2));
		return;
	}
	const id = arg(ctx, 0, 'videoId');
	const cancel = ctx.args.bool('cancel');
	const at = whenFlag(ctx, 'at');
	const timezone = ctx.args.str('timezone');
	const notify = ctx.args.bool('notify');
	ctx.args.done();
	const channelId = await namedChannel(ctx);
	const api = await ctx.api();
	if (cancel) {
		const res = await api.call('delete_VideoScheduleDelete', { path: { id }, channelId });
		ctx.print({ videoId: id, cancelled: res }, () => ctx.t('schedule_cancelled', { id }));
		return;
	}
	if (!at) throw new UsageError('Missing --at <ISO time>');
	const zone = timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const existing = await api.call('get_VideoScheduleFetch', { path: { id }, channelId }).catch(() => null);
	const scheduled = (existing as { result?: { status?: string } | null } | null)?.result?.status === 'scheduled';
	const body = { scheduledPublishDate: at, timezone: zone, ...(notify ? { notifyOnPublish: true } : {}) };
	const res = scheduled ? await api.call('patch_VideoScheduleUpdate', { path: { id }, channelId, body }) : await api.call('post_VideoScheduleCreate', { path: { id }, channelId, body });
	ctx.print({ videoId: id, schedule: res }, () => ctx.t('scheduled', { id, at }));
}

export async function premiere(ctx: Context): Promise<void> {
	const id = arg(ctx, 0, 'videoId');
	const at = whenFlag(ctx, 'at');
	const title = ctx.args.str('title');
	const description = ctx.args.str('description');
	const eventType = ctx.args.oneOf('event', ['jumuah', 'taraweeh', 'conference', 'halqa'] as const);
	const noChat = ctx.args.bool('no-chat');
	ctx.args.done();
	if (!at) throw new UsageError('Missing --at <ISO time>');
	const res = await (await ctx.api()).call('post_VideoPremiereCreate', {
		path: { id },
		body: { scheduledStartTime: at, ...optional('title', title), ...optional('description', description), ...optional('eventType', eventType), ...(noChat ? { allowChat: false } : {}) },
	});
	ctx.print({ videoId: id, premiere: res }, () => ctx.t('premiere_set', { id, at }));
}

// ── bulk, Trash, review ───────────────────────────────────────────────────────────────────────

export async function bulk(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'update|undo|schedule|delete|restore');
	const api = await ctx.api();
	switch (action) {
		case 'update': {
			const ids = idsFlag(ctx);
			const visibility = ctx.args.oneOf('visibility', VISIBILITY);
			const category = ctx.args.str('category');
			const split = (name: string) => {
				const raw = ctx.args.str(name);
				return raw === undefined ? undefined : raw.split(',').map((s) => s.trim()).filter(Boolean);
			};
			const changes = {
				...optional('visibility', visibility),
				...(category !== undefined ? { category: category === '' || category === 'none' ? null : category } : {}),
				...optional('addTags', split('add-tags')),
				...optional('removeTags', split('remove-tags')),
				...optional('addPlaylists', split('add-playlists')),
				...optional('removePlaylists', split('remove-playlists')),
				...optional('language', ctx.args.oneOf('language', LANGUAGES)),
				...optional('commentSettings', ctx.args.oneOf('comments', ['on', 'held', 'off'] as const)),
			};
			ctx.args.done();
			if (!Object.keys(changes).length) throw new UsageError('Nothing to change');
			const channelId = await namedChannel(ctx);
			if (visibility === 'public') await ctx.confirm(agentCopy('confirm_bulk_publish', ctx.lang, { count: ids.length }));
			const res = await api.call('patch_VideoBulkUpdate', { channelId, idempotencyKey: randomUUID(), body: { videoIds: ids, changes } });
			ctx.print(res, () =>
				[ctx.t('bulk_result', { ok: res.summary.succeeded, total: res.summary.total }), ...(res.operationId ? [ctx.t('bulk_undo_hint', { op: res.operationId, ids: ids.join(',') })] : [])].join('\n'),
			);
			return;
		}
		case 'undo': {
			const ids = idsFlag(ctx);
			const operationId = ctx.args.str('operation');
			ctx.args.done();
			if (!operationId) throw new UsageError('Missing --operation <operationId>');
			const res = await api.call('post_VideoBulkUndo', { body: { operationId, ids } });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		case 'schedule': {
			const ids = idsFlag(ctx);
			const startAt = whenFlag(ctx, 'start-at');
			const interval = ctx.args.int('interval', 0, 10080);
			const timezone = ctx.args.str('timezone') ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
			ctx.args.done();
			if (!startAt) throw new UsageError('Missing --start-at <ISO time>');
			const res = await api.call('post_VideoBulkSchedule', { body: { videoIds: ids, startAt, timezone, ...optional('intervalMinutes', interval) } });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		case 'delete': {
			const ids = idsFlag(ctx);
			ctx.args.done();
			const channel = await ctx.channel();
			await ctx.confirm(agentCopy('confirm_bulk_delete', ctx.lang, { count: ids.length }));
			const res = await api.call('post_VideoBulkDelete', { channelId: channel.id, headers: { channelId: channel.id }, body: { videoIds: ids } });
			ctx.print(res, () => ctx.t('trashed_many', { count: ids.length }));
			return;
		}
		case 'restore': {
			const ids = idsFlag(ctx);
			ctx.args.done();
			const res = await api.call('post_VideoBulkRestore', { body: { videoIds: ids } });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		default:
			throw new UsageError(`Unknown bulk command ${action}`);
	}
}

export async function reprocess(ctx: Context): Promise<void> {
	const allFailed = ctx.args.bool('all-failed');
	const cursor = ctx.args.str('cursor');
	ctx.args.done();
	const videoId = ctx.args.positionals[0];
	if (!allFailed && !videoId) throw new UsageError('Give a <videoId> or --all-failed');
	const channel = await ctx.channel();
	const body = allFailed ? { all: true as const, ...optional('cursor', cursor) } : { videoId: videoId! };
	const res = await (await ctx.api()).call('post_ChannelReprocess', { path: { id: channel.id }, body });
	ctx.print(res, () => ctx.t('done'));
}

export async function trash(ctx: Context): Promise<void> {
	const id = arg(ctx, 0, 'videoId');
	ctx.args.done();
	const channel = await ctx.channel();
	const res = await (await ctx.api()).call('delete_VideoDelete', { path: { id }, channelId: channel.id, headers: { channelId: channel.id } });
	ctx.print({ videoId: id, trashed: res }, () => ctx.t('trashed', { id }));
}

export async function restore(ctx: Context): Promise<void> {
	const id = arg(ctx, 0, 'videoId');
	ctx.args.done();
	const res = await (await ctx.api()).call('post_VideoRestore', { path: { id } });
	ctx.print({ videoId: id, restored: res }, () => ctx.t('restored', { id }));
}

export async function review(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'appeal|resubmit');
	const id = arg(ctx, 1, 'videoId');
	const message = ctx.args.str('message');
	ctx.args.done();
	const api = await ctx.api();
	if (action === 'appeal') {
		if (!message) throw new UsageError('Missing --message <why>');
		ctx.print(await api.call('post_VideoReviewAppeal', { path: { id }, body: { message } }), () => ctx.t('appeal_sent', { id }));
		return;
	}
	if (action !== 'resubmit') throw new UsageError(`Unknown review command ${action}`);
	ctx.print(await api.call('post_VideoReviewResubmit', { path: { id } }), () => ctx.t('resubmitted', { id }));
}

// ── notes ─────────────────────────────────────────────────────────────────────────────────────

export async function notes(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'list|add|update|delete|delete-all|export');
	const api = await ctx.api();
	switch (action) {
		case 'list': {
			const videoId = ctx.args.str('video');
			const limit = ctx.args.int('limit', 1, 200);
			const cursor = ctx.args.str('cursor');
			ctx.args.done();
			const res = (await api.call('get_NotesList', { query: { ...optional('videoId', videoId), ...optional('limit', limit), ...optional('cursor', cursor) } })) as {
				notes?: { id: string; videoId: string; startMs: number; body: string }[];
			};
			ctx.print(res, () => table([ctx.t('col_id'), ctx.t('col_video'), ctx.t('col_at'), ctx.t('col_note')], (res.notes ?? []).map((n) => [n.id, n.videoId, clock(n.startMs / 1000), n.body.split('\n')[0]!.slice(0, 60)])));
			return;
		}
		case 'add':
		case 'update': {
			const target = arg(ctx, 1, action === 'add' ? 'videoId' : 'noteId');
			const at = timeFlag(ctx, 'at');
			const end = timeFlag(ctx, 'end');
			const text = ctx.args.str('text');
			ctx.args.done();
			if (at === undefined) throw new UsageError('Missing --at <time>');
			if (!text) throw new UsageError('Missing --text <note>');
			const fields = { startMs: Math.round(at * 1000), body: text, ...(end !== undefined ? { endMs: Math.round(end * 1000) } : {}) };
			const res = action === 'add' ? await api.call('post_NoteCreate', { body: { videoId: target, ...fields } }) : await api.call('put_NoteUpdate', { path: { id: target }, body: fields });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		case 'delete': {
			const id = arg(ctx, 1, 'noteId');
			ctx.args.done();
			ctx.print(await api.call('delete_NoteDelete', { path: { id } }), () => ctx.t('done'));
			return;
		}
		case 'delete-all': {
			const videoId = ctx.args.str('video');
			ctx.args.done();
			await ctx.confirm(videoId ? agentCopy('confirm_notes_delete_video', ctx.lang, { video: videoId }) : agentCopy('confirm_notes_delete_all', ctx.lang));
			ctx.print(await api.call('delete_NotesDeleteAll', { query: optional('videoId', videoId) }), () => ctx.t('done'));
			return;
		}
		case 'export': {
			const videoId = ctx.args.str('video');
			const out = ctx.args.str('out');
			ctx.args.done();
			const markdown = (await api.call('get_NotesExport', { query: { ...optional('videoId', videoId), lang: ctx.lang } })) as unknown;
			const text = typeof markdown === 'string' ? markdown : '';
			if (out) {
				await writeFile(out, text, 'utf8');
				ctx.print({ file: out, bytes: Buffer.byteLength(text) }, () => ctx.t('notes_exported', { file: out }));
				return;
			}
			ctx.io.out(text);
			return;
		}
		default:
			throw new UsageError(`Unknown notes command ${action}`);
	}
}
