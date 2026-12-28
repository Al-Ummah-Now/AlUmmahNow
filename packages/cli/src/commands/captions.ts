/**
 * Group D on the command line (wiki AUN-AGENTS §5.2): captions, transcription and translation
 * jobs, titles from captions, and the channel's Quran translation editions.
 */
import { randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { UsageError } from '../args';
import { CliError, table, type Context } from '../context';

/** The largest caption file the API takes (api-videos subtitle service). */
/** The largest caption file the API takes (shared-types MAX_SUBTITLE_FILE_SIZE, 16 MiB). */
const MAX_CAPTION_BYTES = 16 * 1024 * 1024;
const CAPTION_TYPES: Readonly<Record<string, string>> = { '.vtt': 'text/vtt', '.srt': 'application/x-subrip', '.sbv': 'text/plain' };
const LANG = /^[a-z]{2}(-[A-Za-z]{2,4})?$/;

function arg(ctx: Context, index: number, what: string): string {
	const value = ctx.args.positionals[index];
	if (!value) throw new UsageError(`Missing <${what}>`);
	return value;
}

function languageFlag(ctx: Context, name = 'language', required = true): string | undefined {
	const value = ctx.args.str(name);
	if (value === undefined) {
		if (required) throw new UsageError(`Missing --${name} <code>`);
		return undefined;
	}
	if (!LANG.test(value)) throw new UsageError(`--${name} must be a language code such as ar or en`);
	return value;
}

const VERSION = /^cv_[0-9A-HJKMNP-TV-Z]{26}$/;

function versionOf(value: string): string {
	if (!VERSION.test(value)) throw new UsageError('A version id looks like cv_01KCJ… (see: aun captions list <videoId>)');
	return value;
}

/** From before caption versions, when a language could have two tracks: accepted and ignored. */
const trackFlag = (ctx: Context) => ctx.args.oneOf('track', ['creator', 'machine'] as const);

async function namedChannel(ctx: Context): Promise<string | undefined> {
	return ctx.channelFlag ? (await ctx.channel()).id : undefined;
}

async function output(ctx: Context, text: string, out: string | undefined): Promise<void> {
	if (!out) {
		ctx.io.out(text);
		return;
	}
	await writeFile(out, text, 'utf8');
	if (!ctx.json) ctx.io.err(ctx.t('saved_to', { file: out }));
}

export async function captions(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'list|download|upload|default|remove|version|draft|transcribe|translate|cancel|titles');
	if (action === 'titles') return titles(ctx);
	if (action === 'draft') return draft(ctx);
	if (action === 'version') return version(ctx);
	const videoId = arg(ctx, 1, 'videoId');
	const api = await ctx.api();
	switch (action) {
		case 'list': {
			ctx.args.done();
			const channelId = await namedChannel(ctx);
			const quiet = <T>(p: Promise<T>) => p.catch(() => null);
			const [tracks, versions, jobs, minutes] = await Promise.all([
				api.call('get_SubtitlesList', { path: { videoId }, channelId }),
				quiet(api.call('get_CaptionVersionsList', { path: { videoId } })),
				quiet(api.call('get_CaptionJobsList', { path: { videoId } })),
				quiet(api.call('get_CaptionMinutesGet', { path: { videoId } })),
			]);
			const list = tracks.data.tracks as { language?: string; label?: string; isDefault?: boolean }[];
			const made = versions?.data.versions ?? [];
			ctx.print({ videoId, tracks, versions, jobs, minutes }, () =>
				list.length || made.length
					? [
							table([ctx.t('col_language'), ctx.t('col_name'), ''], list.map((t) => [t.language ?? '', t.label ?? '', t.isDefault ? ctx.t('default_track') : ''])),
							table([ctx.t('col_id'), ctx.t('col_language'), ctx.t('col_version'), ctx.t('col_status')], made.map((v) => [v.id, v.language, String(v.number), ctx.t(v.published ? 'caption_published' : `caption_${v.state}`)])),
						]
							.filter((_, i) => (i ? made.length : list.length))
							.join('\n\n')
					: ctx.t('no_captions'),
			);
			return;
		}
		case 'download': {
			const id = ctx.args.str('caption-version');
			const language = languageFlag(ctx, 'language', !id) ?? '';
			const format = ctx.args.oneOf('format', ['vtt', 'srt'] as const) ?? 'vtt';
			const draft = ctx.args.bool('draft');
			trackFlag(ctx);
			const out = ctx.args.str('out');
			ctx.args.done();
			const path = { videoId, language };
			const text = (id
				? await api.call('get_CaptionVersionDownload', { path: { videoId, versionId: versionOf(id) }, query: { format } })
				: draft
					? await api.call('get_CaptionDraftDownload', { path, query: { format } })
					: await api.call('get_SubtitlesDownload', { path, query: { format } })) as unknown;
			await output(ctx, typeof text === 'string' ? text : '', out);
			return;
		}
		case 'upload': {
			const file = arg(ctx, 2, 'file');
			const language = languageFlag(ctx)!;
			const label = ctx.args.str('label');
			const isDefault = ctx.args.bool('default');
			ctx.args.done();
			const type = CAPTION_TYPES[extname(file).toLowerCase()];
			if (!type) throw new CliError(2, ctx.t('captions_bad_file', { file }));
			const info = await stat(file).catch(() => null);
			if (!info?.isFile()) throw new CliError(1, ctx.t('file_unreadable', { file, reason: 'ENOENT' }));
			if (info.size > MAX_CAPTION_BYTES) throw new CliError(2, ctx.t('captions_bad_file', { file }));
			const form = new FormData();
			form.set('subtitle', new Blob([new Uint8Array(await readFile(file)) as BlobPart], { type }), basename(file));
			form.set('language', language);
			if (label) form.set('label', label);
			if (isDefault) form.set('isDefault', 'true');
			const res = await api.call('post_SubtitlesUpload', { path: { videoId }, channelId: await namedChannel(ctx), body: form });
			ctx.print(res, () => ctx.t('captions_added', { language, id: videoId }));
			return;
		}
		case 'default':
		case 'remove': {
			const language = languageFlag(ctx)!;
			trackFlag(ctx);
			ctx.args.done();
			const channelId = await namedChannel(ctx);
			const path = { videoId, language };
			const res = action === 'default' ? await api.call('put_SubtitlesSetDefault', { path, channelId }) : await api.call('delete_SubtitlesDelete', { path, channelId });
			ctx.print(res, () => ctx.t('done'));
			return;
		}
		case 'transcribe': {
			const language = languageFlag(ctx)!;
			// Accepted and ignored: every run makes a new version
			ctx.args.bool('replace');
			ctx.args.done();
			const res = await api.call('post_CaptionJobCreate', { path: { videoId }, body: { language, requestId: randomUUID() } });
			ctx.print(res, () => ctx.t('caption_job_started', { id: videoId }));
			return;
		}
		case 'translate': {
			const from = languageFlag(ctx, 'from')!;
			const to = (ctx.args.str('to') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
			const source = ctx.args.str('caption-version');
			ctx.args.bool('replace');
			ctx.args.done();
			if (!to.length || to.some((l) => !LANG.test(l))) throw new UsageError('Missing --to <en,ur,…>');
			const res = await api.call('post_CaptionTranslateCreate', { path: { videoId }, body: { sourceLanguage: from, languages: to, ...(source ? { sourceVersionId: versionOf(source) } : {}), requestId: randomUUID() } });
			ctx.print(res, () => ctx.t('caption_job_started', { id: videoId }));
			return;
		}
		case 'cancel': {
			const jobId = arg(ctx, 2, 'jobId');
			ctx.args.done();
			ctx.print(await api.call('post_CaptionJobCancel', { path: { videoId, jobId } }), () => ctx.t('done'));
			return;
		}
		default:
			throw new UsageError(`Unknown captions command ${action}`);
	}
}

/** aun captions version get|publish|unpublish|delete <videoId> <versionId> */
async function version(ctx: Context): Promise<void> {
	const step = arg(ctx, 1, 'get|publish|unpublish|delete');
	const videoId = arg(ctx, 2, 'videoId');
	const path = { videoId, versionId: versionOf(arg(ctx, 3, 'versionId')) };
	ctx.args.done();
	const api = await ctx.api();
	switch (step) {
		case 'get': {
			const res = await api.call('get_CaptionVersionGet', { path });
			ctx.print(res, () => JSON.stringify(res, null, 2));
			return;
		}
		case 'publish': {
			const { data } = await api.call('get_CaptionVersionGet', { path });
			const res = await api.call('post_CaptionVersionPublish', { path, body: { baseVersion: data.version } });
			ctx.print(res, () => ctx.t('captions_published', { language: data.language, id: videoId }));
			return;
		}
		case 'unpublish':
			ctx.print(await api.call('post_CaptionVersionUnpublish', { path }), () => ctx.t('done'));
			return;
		case 'delete':
			ctx.print(await api.call('delete_CaptionVersionDelete', { path }), () => ctx.t('done'));
			return;
		default:
			throw new UsageError(`Unknown version command ${step}`);
	}
}

/** aun captions draft get|publish|discard <videoId> --language <l>: the language's newest unpublished version, else its newest */
async function draft(ctx: Context): Promise<void> {
	const step = arg(ctx, 1, 'get|publish|discard');
	const videoId = arg(ctx, 2, 'videoId');
	const language = languageFlag(ctx)!;
	// Accepted and ignored: what was published before stays as a version
	ctx.args.bool('replace-upload');
	ctx.args.done();
	const api = await ctx.api();
	const path = { videoId, language };
	if (step === 'get') {
		const res = await api.call('get_CaptionDraftGet', { path });
		ctx.print(res, () => JSON.stringify(res, null, 2));
		return;
	}
	if (step === 'discard') {
		ctx.print(await api.call('delete_CaptionDraftDelete', { path }), () => ctx.t('done'));
		return;
	}
	if (step !== 'publish') throw new UsageError(`Unknown draft command ${step}`);
	const current = await api.call('get_CaptionDraftGet', { path }).catch(() => null);
	const baseVersion = current?.data.version;
	if (!baseVersion) throw new CliError(1, ctx.t('captions_no_draft', { language }));
	const res = await api.call('post_CaptionDraftPublish', { path, body: { baseVersion } });
	ctx.print(res, () => ctx.t('captions_published', { language, id: videoId }));
}

/** aun captions titles status|suggest|apply|dismiss <videoId> */
async function titles(ctx: Context): Promise<void> {
	const step = arg(ctx, 1, 'status|suggest|apply|dismiss');
	const videoId = arg(ctx, 2, 'videoId');
	const api = await ctx.api();
	const path = { videoId };
	switch (step) {
		case 'status':
		case 'suggest': {
			ctx.args.done();
			const res = step === 'status' ? await api.call('get_CaptionTitleStatus', { path }) : await api.call('post_CaptionTitleSuggest', { path });
			ctx.print(res, () => JSON.stringify(res, null, 2));
			return;
		}
		case 'apply': {
			const ar = ctx.args.str('title-ar');
			const en = ctx.args.str('title-en');
			const expected = ctx.args.str('expected');
			ctx.args.done();
			if (!ar || !en) throw new UsageError('Missing --title-ar and --title-en');
			ctx.print(await api.call('put_CaptionTitleApply', { path, body: { ar, en, expected: expected ?? '' } }), () => ctx.t('done'));
			return;
		}
		case 'dismiss':
			ctx.args.done();
			ctx.print(await api.call('delete_CaptionTitleDismiss', { path }), () => ctx.t('done'));
			return;
		default:
			throw new UsageError(`Unknown titles command ${step}`);
	}
}

/** aun channels quran get|catalog|set|reset|viewer-titles */
export async function quran(ctx: Context): Promise<void> {
	const action = arg(ctx, 0, 'get|catalog|set|reset|viewer-titles');
	const api = await ctx.api();
	if (action === 'catalog') {
		const language = languageFlag(ctx, 'language', false);
		ctx.args.done();
		const res = await api.call('get_QuranTranslationsList', { query: language ? { language } : {} });
		ctx.print(res, () => table([ctx.t('col_id'), ctx.t('col_name'), ctx.t('col_language')], res.data.editions.map((e) => [String(e.id), e.author ? `${e.name} (${e.author})` : e.name, e.language])));
		return;
	}
	const channelId = (await ctx.channel()).id;
	switch (action) {
		case 'get': {
			ctx.args.done();
			const [quranRes, settings] = await Promise.all([api.call('get_ChannelQuranTranslationsGet', { path: { channelId } }), api.call('get_ChannelTranslationSettingsGet', { path: { channelId } })]);
			ctx.print({ channelId, quran: quranRes, settings }, () => JSON.stringify({ quran: quranRes, settings }, null, 2));
			return;
		}
		case 'set': {
			const language = languageFlag(ctx)!;
			const id = ctx.args.int('translation', 1, 1_000_000);
			ctx.args.done();
			if (id === undefined) throw new UsageError('Missing --translation <id> (see: aun channels quran catalog)');
			ctx.print(await api.call('put_ChannelQuranTranslationSet', { path: { channelId, language }, body: { id } }), () => ctx.t('done'));
			return;
		}
		case 'reset': {
			const language = languageFlag(ctx)!;
			ctx.args.done();
			ctx.print(await api.call('delete_ChannelQuranTranslationReset', { path: { channelId, language } }), () => ctx.t('done'));
			return;
		}
		case 'viewer-titles': {
			const state = arg(ctx, 1, 'on|off');
			ctx.args.done();
			if (state !== 'on' && state !== 'off') throw new UsageError('Use: aun channels quran viewer-titles on|off');
			ctx.print(await api.call('put_ChannelTranslationSettingsSet', { path: { channelId }, body: { viewerTitles: state === 'on' } }), () => ctx.t('done'));
			return;
		}
		default:
			throw new UsageError(`Unknown quran command ${action}`);
	}
}
