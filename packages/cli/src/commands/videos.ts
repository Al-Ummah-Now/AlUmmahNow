/**
 * Group B on the command line (wiki AUN-AGENTS §5.2): uploads (resumable), batch uploads, URL
 * pulls, upload status and thumbnails. A visibility left out follows the channel's upload
 * defaults (AGT-D7).
 */
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { UsageError } from '../args';
import { CliError, describeError, type Context } from '../context';
import { fmtNumber } from '../copy';
import { fingerprintOf, localFile, transfer, TransferError, type LocalFile } from '../upload/tus';

const VISIBILITY = ['public', 'unlisted', 'private'] as const;
const MAX_BATCH = 15;

interface Metadata {
	title?: string;
	description?: string;
	tags?: string;
	visibility?: (typeof VISIBILITY)[number];
	isDraft?: boolean;
	format?: 'short';
	category?: string;
	titleLocalized?: Record<string, string>;
	descriptionLocalized?: Record<string, string>;
}

function metadata(ctx: Context): Metadata {
	const title = ctx.args.str('title');
	const description = ctx.args.str('description');
	const tags = ctx.args.str('tags');
	const visibility = ctx.args.oneOf('visibility', VISIBILITY);
	const category = ctx.args.str('category');
	const titleEn = ctx.args.str('title-en');
	const titleAr = ctx.args.str('title-ar');
	const descriptionEn = ctx.args.str('description-en');
	const descriptionAr = ctx.args.str('description-ar');
	const both = (en?: string, ar?: string) => (en || ar ? { ...(en ? { en } : {}), ...(ar ? { ar } : {}) } : undefined);
	const titleLocalized = both(titleEn, titleAr);
	const descriptionLocalized = both(descriptionEn, descriptionAr);
	return {
		...(title !== undefined ? { title } : {}),
		...(description !== undefined ? { description } : {}),
		...(tags !== undefined ? { tags } : {}),
		...(visibility ? { visibility } : {}),
		...(ctx.args.bool('draft') ? { isDraft: true } : {}),
		...(ctx.args.bool('short') ? { format: 'short' as const } : {}),
		...(category ? { category } : {}),
		...(titleLocalized ? { titleLocalized } : {}),
		...(descriptionLocalized ? { descriptionLocalized } : {}),
	};
}

/** The file, or a CliError a person can act on. */
async function openFile(ctx: Context, path: string): Promise<LocalFile> {
	try {
		return await localFile(path);
	} catch (error) {
		const code = (error as { code?: string }).code;
		if (code === 'ETYPE') throw new CliError(2, ctx.t('file_type', { file: path }));
		throw new CliError(1, ctx.t('file_unreadable', { file: path, reason: code ?? String(error) }));
	}
}

function progressReporter(ctx: Context) {
	let last = -1;
	const mb = (n: number) => `${fmtNumber(Math.round(n / (1024 * 1024)), ctx.lang)} MB`;
	return {
		progress(done: number, total: number) {
			const pct = total ? Math.floor((done / total) * 100) : 100;
			if (pct === last || ctx.json) return;
			last = pct;
			ctx.io.err(ctx.t('upload_progress', { done: mb(done), total: mb(total), pct }));
		},
		resumed(done: number, total: number) {
			if (!ctx.json) ctx.io.err(ctx.t('upload_resumed', { done: mb(done), total: mb(total) }));
		},
	};
}

async function sendAndComplete(ctx: Context, file: LocalFile, grant: { videoId: string; tusSessionId: string; chunkSize: number; tusUploadId?: string }, channelId: string) {
	try {
		await transfer(ctx, file, grant, channelId, progressReporter(ctx));
	} catch (error) {
		if (error instanceof TransferError) throw new CliError(1, ctx.t('upload_failed', { reason: error.message }));
		throw new CliError(1, ctx.t('upload_failed', { reason: describeError(error, ctx.lang) }));
	}
	return (await ctx.api()).call('post_UploadCompleteEndpoint', { channelId, body: { videoId: grant.videoId, fileSize: file.size } });
}

export async function upload(ctx: Context): Promise<void> {
	const path = ctx.args.positionals[0];
	if (!path) throw new UsageError('Missing <file>');
	const meta = metadata(ctx);
	ctx.args.done();
	const file = await openFile(ctx, path);
	const title = meta.title ?? basename(file.name, extname(file.name));
	const channel = await ctx.channel();
	const fingerprint = await fingerprintOf(file);
	const api = await ctx.api();
	const init = await api.call('post_UploadInitiateEndpoint', {
		channelId: channel.id,
		idempotencyKey: randomUUID(),
		body: { ...meta, title, fileSize: file.size, mimeType: file.type, fingerprint } as never,
	});
	const grant = init.result;
	await sendAndComplete(ctx, file, grant, channel.id);
	ctx.print({ videoId: grant.videoId, channelId: channel.id, reused: grant.reused ?? false }, () => ctx.t('upload_done', { id: grant.videoId }));
}

export async function batchUpload(ctx: Context): Promise<void> {
	const paths = [...ctx.args.positionals];
	if (!paths.length) throw new UsageError('Missing <files…>');
	if (paths.length > MAX_BATCH) throw new UsageError(`At most ${MAX_BATCH} files per batch`);
	const meta = metadata(ctx);
	if (meta.title || meta.titleLocalized || meta.descriptionLocalized) throw new UsageError('Titles come from the file names in a batch: leave out --title');
	ctx.args.done();
	const files = await Promise.all(paths.map((p) => openFile(ctx, p)));
	const channel = await ctx.channel();
	const fingerprints = await Promise.all(files.map((f) => fingerprintOf(f)));
	const api = await ctx.api();
	const res = await api.call('post_UploadBatchInitiateEndpoint', {
		channelId: channel.id,
		idempotencyKey: randomUUID(),
		body: {
			videos: files.map((f, i) => ({
				title: basename(f.name, extname(f.name)).slice(0, 100),
				fileSize: f.size,
				mimeType: f.type,
				fileName: f.name,
				fingerprint: fingerprints[i],
				...(meta.description !== undefined ? { description: meta.description } : {}),
				...(meta.tags !== undefined ? { tags: meta.tags } : {}),
				...(meta.visibility ? { visibility: meta.visibility } : {}),
				...(meta.format ? { format: meta.format } : {}),
				...(meta.isDraft ? { isDraft: true } : {}),
			})),
			sharedMetadata: { channelId: channel.id, ...(meta.category ? { category: meta.category } : {}) },
		} as never,
	});
	// Results are in file order; deferred indexes (over the person's limit) have none
	const deferred = new Set(res.deferred?.indexes ?? []);
	const done: { file: string; videoId: string }[] = [];
	let next = 0;
	for (let i = 0; i < files.length; i++) {
		if (deferred.has(i)) continue;
		const grant = res.result[next++];
		if (!grant) break;
		if (!ctx.json) ctx.io.err(`${files[i]!.name}`);
		await sendAndComplete(ctx, files[i]!, grant, channel.id);
		done.push({ file: files[i]!.path, videoId: grant.videoId });
		if (!ctx.json) ctx.io.err(ctx.t('upload_done', { id: grant.videoId }));
	}
	const deferredFiles = [...deferred].map((i) => files[i]!.path);
	ctx.print({ uploaded: done, deferred: deferredFiles, retryAt: res.deferred?.retryAt ?? null }, () =>
		[
			ctx.t('batch_done', { count: done.length }),
			...(deferredFiles.length ? [ctx.t('batch_deferred', { count: deferredFiles.length, at: res.deferred?.retryAt ?? '' }), ...deferredFiles.map((f) => `  ${f}`)] : []),
		].join('\n'),
	);
}

export async function pull(ctx: Context): Promise<void> {
	const url = ctx.args.positionals[0];
	if (!url || !/^https:\/\//i.test(url)) throw new UsageError('Missing <https-url>');
	const meta = metadata(ctx);
	if (!meta.title) throw new UsageError('Missing --title');
	ctx.args.done();
	const channel = await ctx.channel();
	const res = await (await ctx.api()).call('post_UploadPullEndpoint', { channelId: channel.id, idempotencyKey: randomUUID(), body: { url, ...meta } as never });
	ctx.print({ ...res.result, channelId: channel.id }, () => ctx.t('pull_started', { id: res.result.videoId }));
}

export async function status(ctx: Context): Promise<void> {
	const id = ctx.args.positionals[0];
	if (!id) throw new UsageError('Missing <videoId>');
	const withResume = ctx.args.bool('resume');
	ctx.args.done();
	const api = await ctx.api();
	const channelId = ctx.channelFlag ? (await ctx.channel()).id : undefined;
	const [res, resume] = await Promise.all([
		api.call('get_VideoUploadStatus', { path: { id }, channelId }),
		withResume ? api.call('get_UploadResumeEndpoint', { path: { videoId: id }, channelId }).then((r) => r.result).catch(() => null) : Promise.resolve(undefined),
	]);
	const s = res.result;
	ctx.print({ ...s, ...(resume !== undefined ? { resume } : {}) }, () =>
		[
			`${ctx.t('col_status')}: ${ctx.t(`status_${s.status}` as 'status_ready')} (${fmtNumber(Math.round(s.progress), ctx.lang)}%)`,
			...(s.metadata?.title ? [`${ctx.t('col_title')}: ${s.metadata.title}`] : []),
			...(s.message ? [s.message] : []),
		].join('\n'),
	);
}

const IMAGE_TYPES: Readonly<Record<string, string>> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;

async function imageFrom(ctx: Context, source: string): Promise<{ bytes: Uint8Array; type: string; name: string }> {
	if (/^https:\/\//i.test(source)) {
		const res = await ctx.io.fetch(source, { headers: { Accept: 'image/jpeg, image/png, image/webp' } }).catch(() => null);
		const type = (res?.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
		if (!res?.ok || !Object.values(IMAGE_TYPES).includes(type)) throw new CliError(1, ctx.t('thumbnail_bad', { file: source }));
		const bytes = new Uint8Array(await res.arrayBuffer());
		if (bytes.byteLength > THUMBNAIL_MAX_BYTES) throw new CliError(2, ctx.t('thumbnail_bad', { file: source }));
		return { bytes, type, name: `thumbnail.${type.split('/')[1] === 'jpeg' ? 'jpg' : type.split('/')[1]}` };
	}
	const type = IMAGE_TYPES[extname(source).toLowerCase()];
	if (!type) throw new CliError(2, ctx.t('thumbnail_bad', { file: source }));
	const info = await stat(source).catch(() => null);
	if (!info?.isFile()) throw new CliError(1, ctx.t('file_unreadable', { file: source, reason: 'ENOENT' }));
	if (info.size > THUMBNAIL_MAX_BYTES) throw new CliError(2, ctx.t('thumbnail_bad', { file: source }));
	return { bytes: new Uint8Array(await readFile(source)), type, name: basename(source) };
}

export async function thumbnail(ctx: Context): Promise<void> {
	const [id, source] = ctx.args.positionals;
	if (!id || !source) throw new UsageError('Missing <videoId> <image file or https URL>');
	ctx.args.done();
	const image = await imageFrom(ctx, source);
	const channelId = ctx.channelFlag ? (await ctx.channel()).id : undefined;
	const form = new FormData();
	form.set('thumbnail', new Blob([image.bytes as BlobPart], { type: image.type }), image.name);
	const res = await (await ctx.api()).call('post_VideoThumbnailUpload', { path: { id }, channelId, body: form });
	ctx.print({ videoId: id, thumbnail: res.result }, () => ctx.t('thumbnail_done', { id }));
}
