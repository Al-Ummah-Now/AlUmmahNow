/**
 * Caption versions (AUN-CAPTIONS; shared-types caption-versions.ts, search migration 0189).
 *
 * Who holds what:
 * - `caption_versions` (SEARCH_DB): which versions exist, their numbers, and which one is published.
 *   A unique index allows one published version per video and language.
 * - `<videoId>/versions/<lang>/<id>.json` (subtitles bucket): a version's text. Its `version` counts
 *   the saves and is what an editor's `baseVersion` is checked against; the row has a copy of it.
 *   Who made, edited and published a version is on its row only: files and tracks name no person.
 * - `<videoId>/<lang>.vtt` and `metadata.json`: what viewers get. Only syncPublished writes them,
 *   from the rows, so whatever happens at the same moment they end as the rows say.
 *
 * A swap is one database step (the last one wins) and then syncPublished: the language's file is
 * replaced in place, never removed first, so viewers always have the old track or the new one.
 *
 * What a step leaves undone is known in the database (`synced_seq` behind `publish_seq`, a row in
 * `caption_version_deletions`) and finished by the next read or by the queue (finish-changes.ts).
 */
import {
	CAPTION_UNPUBLISHED_FLAG,
	MessageType,
	captionCuesFromVtt,
	captionDraftKey,
	captionDraftsPrefix,
	captionVersionFolder,
	captionVersionId,
	captionVersionKey,
	captionVersionOriginalKey,
	captionVersionSnapshotKey,
	captionVersionVttKey,
	hasCaptionQuranMarkers,
	pendingQuranSuggestions,
	renderCaptionVtt,
	resolveDisplayName,
	subtitleTrackKey,
	subtitleTrackSource,
	subtitleVideoFields,
	type CaptionCue,
	type CaptionDraft,
	type CaptionDraftOrigin,
	type CaptionVersion,
	type CaptionJobStatus,
	type CaptionVersionFile,
	type CaptionVersionKind,
	type CaptionVersionState,
	type NameFields,
	type SubtitleMetadata,
	type SubtitleTrack,
	type VideoObject,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import R2Repository, { CREATE_ONLY, casBackoff } from '../r2Repo';
import { SubtitleService } from '../subtitles';
import { patchVideo } from '../videoWrites';
import Queue from '../queue';
import { kickCaptionChanges } from './finish-changes';
import { containsQuranText } from './sources';

export interface CaptionVersionsEnv {
	SEARCH_DB?: unknown;
	subtitles: R2Bucket;
	videos: R2Bucket;
	profiles?: R2Bucket;
	/** The API's own origin, which serves the tracks */
	Audience?: unknown;
	/** Tells the processor that what viewers see changed */
	queue?: unknown;
	ADMIN_JOBS_QUEUE?: unknown;
}

/** On a draft file from before versions: its text is a version now. */
export const DRAFT_ADOPTED = 'adopted';

export class CaptionVersionError extends Error {
	constructor(readonly status: 400 | 404 | 409 | 503, readonly code: string, readonly extra: Record<string, unknown> = {}) {
		super(code);
	}
}

export interface VersionRow {
	id: string;
	video_id: string;
	language: string;
	number: number;
	kind: CaptionVersionKind;
	state: CaptionVersionState;
	error: string | null;
	label: string | null;
	source_version_id: string | null;
	source_language: string | null;
	source_number: number | null;
	job_id: string | null;
	request_key: string | null;
	provider: string | null;
	model: string | null;
	created_by: string | null;
	created_at: string;
	updated_by: string | null;
	updated_at: string;
	edit_version: number;
	edited: number;
	cues: number;
	pending_quran: number;
	lines_needing_review: number;
	file_format: string | null;
	raw_version: number | null;
	content_hash: string | null;
	legacy_ref: string | null;
	adopted_by: string | null;
	published: number;
	published_at: string | null;
	published_by: string | null;
	published_version: number | null;
}

export const versionsDb = (env: Pick<CaptionVersionsEnv, 'SEARCH_DB'>): D1Database => {
	if (!env.SEARCH_DB) throw new CaptionVersionError(503, 'busy');
	return env.SEARCH_DB as D1Database;
};

const JSON_FILE = { httpMetadata: { contentType: 'application/json' } };

// --- Rows ---------------------------------------------------------------------

/** What a new row needs; the rest has defaults. */
export type NewVersion = Pick<VersionRow, 'id' | 'video_id' | 'language' | 'kind' | 'state' | 'created_at'> & Partial<Omit<VersionRow, 'number' | 'published'>>;

const COLUMNS = [
	'id', 'video_id', 'language', 'kind', 'state', 'error', 'label', 'source_version_id', 'source_language', 'source_number', 'job_id', 'request_key', 'provider', 'model',
	'created_by', 'created_at', 'updated_by', 'updated_at', 'edit_version', 'edited', 'cues', 'pending_quran', 'lines_needing_review', 'file_format', 'raw_version', 'content_hash',
	'legacy_ref', 'adopted_by',
] as const satisfies ReadonlyArray<keyof VersionRow>;

const NUMBERS = new Set<string>(['edit_version', 'edited', 'cues', 'pending_quran', 'lines_needing_review']);

/**
 * The statements that add `row` with the next number of its video and language, for one batch.
 * Nothing happens when it is there already (same id, job, press or older draft) or `only` is false.
 */
export function insertVersion(db: D1Database, row: NewVersion, only: { sql: string; values: unknown[] } = { sql: '1 = 1', values: [] }): D1PreparedStatement[] {
	const absent = `NOT EXISTS (SELECT 1 FROM caption_versions x WHERE x.id = ? OR x.job_id = ? OR x.request_key = ? OR (x.video_id = ? AND x.language = ? AND x.legacy_ref = ?)) AND (${only.sql})`;
	const absentValues = [row.id, row.job_id ?? null, row.request_key ?? null, row.video_id, row.language, row.legacy_ref ?? null, ...only.values];
	const values = COLUMNS.map((column) => {
		if (column === 'updated_at') return row.updated_at ?? row.created_at;
		return row[column] ?? (NUMBERS.has(column) ? 0 : null);
	});
	return [
		db
			.prepare(
				`INSERT INTO caption_version_counters (video_id, language, last_number, publish_seq) SELECT ?, ?, 1, 0 WHERE ${absent}
				 ON CONFLICT (video_id, language) DO UPDATE SET last_number = last_number + 1`,
			)
			.bind(row.video_id, row.language, ...absentValues),
		db
			.prepare(
				`INSERT INTO caption_versions (${COLUMNS.join(', ')}, number)
				 SELECT ${COLUMNS.map(() => '?').join(', ')}, c.last_number FROM caption_version_counters c WHERE c.video_id = ? AND c.language = ? AND ${absent}`,
			)
			.bind(...values, row.video_id, row.language, ...absentValues),
	];
}

/** The statements that make `id` the language's published version, for one batch; nothing happens unless `only` holds. */
export function publishStatements(
	db: D1Database,
	p: { videoId: string; language: string; id: string; version: number; by: string | null; at: string },
	only: { sql: string; values: unknown[] } = { sql: `EXISTS (SELECT 1 FROM caption_versions r WHERE r.id = ? AND r.state = 'ready')`, values: [p.id] },
): D1PreparedStatement[] {
	return [
		db.prepare(`UPDATE caption_version_counters SET publish_seq = publish_seq + 1 WHERE video_id = ? AND language = ? AND ${only.sql}`).bind(p.videoId, p.language, ...only.values),
		db.prepare(`UPDATE caption_versions SET published = 0 WHERE video_id = ? AND language = ? AND published = 1 AND id <> ? AND ${only.sql}`).bind(p.videoId, p.language, p.id, ...only.values),
		db.prepare(`UPDATE caption_versions SET published = 1, published_at = ?, published_by = ?, published_version = ? WHERE id = ? AND ${only.sql}`).bind(p.at, p.by, p.version, p.id, ...only.values),
	];
}

const changes = (result: { meta?: { changes?: number } } | undefined) => Number(result?.meta?.changes ?? 0);

export async function versionRow(env: Pick<CaptionVersionsEnv, 'SEARCH_DB'>, videoId: string, id: string): Promise<VersionRow | null> {
	return versionsDb(env).prepare('SELECT * FROM caption_versions WHERE id = ? AND video_id = ?').bind(id, videoId).first<VersionRow>();
}

/** A video's versions, newest first. */
export async function versionRows(env: Pick<CaptionVersionsEnv, 'SEARCH_DB'>, videoId: string, language?: string): Promise<VersionRow[]> {
	const db = versionsDb(env);
	const query = language
		? db.prepare('SELECT * FROM caption_versions WHERE video_id = ? AND language = ? ORDER BY number DESC').bind(videoId, language)
		: db.prepare('SELECT * FROM caption_versions WHERE video_id = ? ORDER BY created_at DESC, number DESC').bind(videoId);
	return (await query.all<VersionRow>()).results ?? [];
}

export const publishedRow = (env: Pick<CaptionVersionsEnv, 'SEARCH_DB'>, videoId: string, language: string): Promise<VersionRow | null> =>
	versionsDb(env).prepare('SELECT * FROM caption_versions WHERE video_id = ? AND language = ? AND published = 1').bind(videoId, language).first<VersionRow>();

// --- Text -----------------------------------------------------------------------

export const readVersionFile = async (bucket: R2Bucket, row: Pick<VersionRow, 'id' | 'video_id' | 'language'>): Promise<CaptionVersionFile | null> => {
	const object = await bucket.get(captionVersionKey(row.video_id, row.language, row.id));
	return object ? ((await object.json()) as CaptionVersionFile) : null;
};

/** The row's copy of what its file says. */
const mirror = (file: CaptionDraft) => ({
	edit_version: file.version,
	edited: file.edited ? 1 : 0,
	cues: file.cues.length,
	pending_quran: pendingQuranSuggestions(file.cues),
	lines_needing_review: file.cues.filter((cue) => cue.translationNeedsReview).length,
});
export const versionCounts = mirror;

/** Copies the file's counts to the row, unless the row already has a later save's. `by`: who saved; the file itself names nobody. */
function mirrorStatement(db: D1Database, row: Pick<VersionRow, 'id'>, file: CaptionDraft, by: string): D1PreparedStatement {
	const m = mirror(file);
	return db
		.prepare('UPDATE caption_versions SET edit_version = ?, edited = ?, cues = ?, pending_quran = ?, lines_needing_review = ?, updated_at = ?, updated_by = ? WHERE id = ? AND edit_version <= ?')
		.bind(m.edit_version, m.edited, m.cues, m.pending_quran, m.lines_needing_review, file.updatedAt, by, row.id, m.edit_version);
}

/** The version as WebVTT, Quran as markers: an uploaded file as it is until somebody edits it. */
export async function versionVtt(bucket: R2Bucket, row: VersionRow, file: CaptionDraft): Promise<string> {
	if (row.raw_version !== null && row.raw_version === file.version) {
		const raw = await bucket.get(captionVersionVttKey(row.video_id, row.language, row.id));
		if (raw) return raw.text();
	}
	return renderCaptionVtt(file);
}

/** The text a published version is live with. */
async function publishedFile(bucket: R2Bucket, row: VersionRow): Promise<CaptionDraft> {
	const snapshot = await bucket.get(captionVersionSnapshotKey(row.video_id, row.language, row.id, Number(row.published_version)));
	if (!snapshot) throw new CaptionVersionError(503, 'busy', { reason: 'published text missing', versionId: row.id });
	return (await snapshot.json()) as CaptionDraft;
}

// --- What viewers get -------------------------------------------------------------

const isUpload = (row: Pick<VersionRow, 'kind'>) => row.kind === 'upload' || row.kind === 'import';

function trackOf(env: CaptionVersionsEnv, row: VersionRow, file: CaptionDraft, vtt: string, own: SubtitleTrack[]): SubtitleTrack {
	// The track a version was made from keeps its id and size: what refers to it (the kids check) sees no change
	const same = own.find((t) => t.versionId === row.id || (!t.versionId && t.uploadedAt === row.published_at && (subtitleTrackSource(t) === 'creator') === isUpload(row)));
	const upload = isUpload(row);
	const origin: CaptionDraftOrigin = file.origin;
	return {
		id: same?.id ?? crypto.randomUUID(),
		language: row.language,
		label: row.label ?? new SubtitleService().getLanguageLabel(row.language),
		kind: 'subtitles',
		isDefault: own.some((t) => t.isDefault),
		...(upload ? { origin: 'upload' as const } : { isAutoGenerated: true, origin: file.edited ? ('machine_edited' as const) : ('machine' as const), draftOrigin: origin }),
		...(row.kind === 'translate' ? { machineTranslation: true, ...(row.source_language ? { sourceLanguage: row.source_language } : {}) } : {}),
		versionId: row.id,
		versionEdit: Number(row.published_version),
		hasQuranText: containsQuranText(vtt),
		// Who it was is on the row, where an account erasure finds it
		uploadedBy: '',
		uploadedAt: row.published_at ?? row.created_at,
		fileSize: (same && !same.versionId && same.fileSize) || new TextEncoder().encode(vtt).length,
		format: (row.file_format as SubtitleTrack['format'] | null) ?? 'vtt',
		url: `${String(env.Audience ?? '').replace(/\/$/, '')}/api/videos/${row.video_id}/subtitles/${row.language}`,
		status: 'ready',
	};
}

const SYNC_ATTEMPTS = 12;
const sameLanguage = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Makes what viewers get what the rows say, for one language: the file, its entry in the metadata
 * and the video record. Each write is conditional and carries the count of the swap it is of, so an
 * older one never lands on a newer one; run again it changes nothing.
 *
 * The file says which version it is and where that version's uploaded original is, so every format is
 * read from the one file viewers have. The files the release before versions read elsewhere are removed.
 *
 * A language taken down keeps an empty file marked `unpublished` (nobody is served it): removing it
 * could race with a publish, a conditional write cannot.
 *
 * When it fails, the queue does it again. `repair`: that, or a read, finishing what another request
 * began; the search text and pages are then told here, since that request did not.
 */
export async function syncPublished(env: CaptionVersionsEnv, videoId: string, language: string, opts: { makeDefault?: boolean; repair?: boolean } = {}): Promise<SubtitleTrack[]> {
	try {
		return await writePublished(env, videoId, language, opts);
	} catch (error) {
		if (!opts.repair) await kickCaptionChanges(env);
		throw error;
	}
}

async function writePublished(env: CaptionVersionsEnv, videoId: string, language: string, opts: { makeDefault?: boolean; repair?: boolean }): Promise<SubtitleTrack[]> {
	const db = versionsDb(env);
	const bucket = env.subtitles;
	for (let attempt = 1; attempt <= SYNC_ATTEMPTS; attempt++) {
		if (attempt > 1) await casBackoff(attempt);
		const [published, counter] = await db.batch([
			db.prepare('SELECT * FROM caption_versions WHERE video_id = ? AND language = ? AND published = 1').bind(videoId, language),
			db.prepare('SELECT publish_seq FROM caption_version_counters WHERE video_id = ? AND language = ?').bind(videoId, language),
		]);
		const row = (published!.results as VersionRow[])[0] ?? null;
		const seq = Number((counter!.results as Array<{ publish_seq: number }>)[0]?.publish_seq ?? 0);
		const file = row ? await publishedFile(bucket, row) : null;
		const vtt = row ? await versionVtt(bucket, row, file!) : 'WEBVTT\n';

		const key = subtitleTrackKey(videoId, { language: row?.language ?? language });
		const held = await bucket.get(key);
		const heldSeq = Number(held?.customMetadata?.seq ?? 0);
		if (heldSeq > seq) continue;
		const current = held?.customMetadata?.seq === String(seq);
		if (!current && (row || held)) {
			if (held && !held.customMetadata?.versionId && held.customMetadata?.[CAPTION_UNPUBLISHED_FLAG] !== '1') await keepUnlistedFile(env, videoId, key, language, await held.text());
			const customMetadata: Record<string, string> = row
				? {
						versionId: row.id,
						seq: String(seq),
						track: isUpload(row) ? 'creator' : 'machine',
						// Until somebody edits it, the file as it was uploaded can be had too
						...(isUpload(row) && row.file_format && row.published_version === row.raw_version
							? { format: row.file_format, original: captionVersionOriginalKey(videoId, row.language, row.id, row.file_format) }
							: {}),
						...(hasCaptionQuranMarkers(vtt) ? { quran: '1', ...(row.kind === 'translate' ? { qtr: '1' } : {}) } : {}),
					}
				: { [CAPTION_UNPUBLISHED_FLAG]: '1', seq: String(seq) };
			const written = await bucket.put(key, vtt, {
				httpMetadata: { contentType: 'text/vtt' },
				customMetadata,
				onlyIf: held ? { etagMatches: held.etag } : CREATE_ONLY,
			});
			if (!written) continue;
		}

		let newer = false;
		let leftovers: string[] = [];
		const metadata = await new R2Repository<SubtitleMetadata>(bucket).updateObject(
			`${videoId}/metadata.json`,
			(stored) => {
				newer = (stored.publishSeq?.[language.toLowerCase()] ?? -1) > seq;
				if (newer) return false;
				const own = stored.tracks.filter((t) => sameLanguage(t.language, language));
				const track = row && trackOf(env, row, file!, vtt, own);
				if (track && opts.makeDefault) track.isDefault = true;
				leftovers = own.map((t) => subtitleTrackKey(videoId, t)).filter((k) => k !== key);
				const settled =
					stored.publishSeq?.[language.toLowerCase()] === seq &&
					own.length === (track ? 1 : 0) &&
					(!track || (own[0]!.versionId === track.versionId && own[0]!.versionEdit === track.versionEdit && !!own[0]!.isDefault === !!track.isDefault && !own[0]!.storedAs));
				if (settled) return false;
				const at = stored.tracks.findIndex((t) => sameLanguage(t.language, language));
				const others = stored.tracks.filter((t) => !sameLanguage(t.language, language)).map((t) => (track?.isDefault && opts.makeDefault ? { ...t, isDefault: false } : t));
				if (track) others.splice(at < 0 ? others.length : stored.tracks.slice(0, at).filter((t) => !sameLanguage(t.language, language)).length, 0, track);
				stored.tracks = others;
				stored.publishSeq = { ...stored.publishSeq, [language.toLowerCase()]: seq };
				stored.dateModified = new Date().toISOString();
				return true;
			},
			{ initial: () => new SubtitleService().createMetadata(videoId, []) },
		);
		if (newer) continue;
		await removeOldFiles(env, videoId, row?.language ?? language, metadata!.tracks, leftovers);
		const recorded = await copyTracksToVideo(env, videoId);
		// The request that made the change may have died before it could say so
		if (opts.repair) await tellOfChange(env, videoId, language);
		// Done only when all of it is written. With no video record there is nothing to repair later either
		const [, after] = await db.batch([
			db.prepare('UPDATE caption_version_counters SET synced_seq = ? WHERE video_id = ? AND language = ? AND synced_seq < ? AND ? = 1').bind(seq, videoId, language, seq, recorded || opts.repair ? 1 : 0),
			db.prepare('SELECT publish_seq FROM caption_version_counters WHERE video_id = ? AND language = ?').bind(videoId, language),
		]);
		if (Number((after!.results as Array<{ publish_seq: number }>)[0]?.publish_seq ?? 0) === seq) return metadata!.tracks;
	}
	throw new CaptionVersionError(503, 'busy');
}

/** What viewers see changed, and nobody said so: the search text and pages follow (processor, VideoEdit). */
async function tellOfChange(env: CaptionVersionsEnv, videoId: string, language: string): Promise<void> {
	if (!env.queue) return;
	const video = await new R2Repository<VideoObject>(env.videos).getObject(videoId);
	if (video) await new Queue(env.queue).send(MessageType.VideoEdit, { videoId, userId: video.userId, channelId: video.channelId, timestamp: new Date().toISOString(), action: 'caption_publish', language });
}

/**
 * The places only the release before versions reads: a language's second track, and the file as it was
 * uploaded. That release runs on during a rollout and after a rollback, and would show their text after
 * it was replaced or taken down. The versions have it by now; a creator's file no list names becomes one first.
 */
async function removeOldFiles(env: CaptionVersionsEnv, videoId: string, language: string, tracks: readonly SubtitleTrack[], leftovers: readonly string[]): Promise<void> {
	const plain = subtitleTrackKey(videoId, { language });
	const besides = [subtitleTrackKey(videoId, { language, storedAs: 'creator' }), subtitleTrackKey(videoId, { language, storedAs: 'machine' })];
	const old = new Set([...leftovers, ...besides, ...['vtt', 'srt', 'sbv'].map((format) => `${videoId}/original/${language}.${format}`)]);
	for (const track of tracks) old.delete(subtitleTrackKey(videoId, track));
	old.delete(plain);
	if (old.has(besides[0]!) && !leftovers.includes(besides[0]!)) {
		const unlisted = await env.subtitles.get(besides[0]!);
		if (unlisted) await keepUnlistedFile(env, videoId, besides[0]!, language, await unlisted.text());
	}
	await env.subtitles.delete([...old]);
}

/** A caption file no track lists (an import that stopped half way, before versions) becomes a version before another takes its place. */
async function keepUnlistedFile(env: CaptionVersionsEnv, videoId: string, key: string, language: string, vtt: string): Promise<void> {
	const tracks = ((await (await env.subtitles.get(`${videoId}/metadata.json`))?.json()) as SubtitleMetadata | undefined)?.tracks ?? [];
	if (tracks.some((t) => subtitleTrackKey(videoId, t) === key) || !captionCuesFromVtt(vtt).length) return;
	await addFileVersion(env, { videoId, language, kind: 'upload', vtt, original: vtt, format: 'vtt', userId: null, once: true });
}

/**
 * The video record's copy of the metadata's tracks: read again until it is a copy of the metadata as it
 * is now. False when the video has no record (deleted); anything else that keeps it from being written throws.
 */
async function copyTracksToVideo(env: CaptionVersionsEnv, videoId: string): Promise<boolean> {
	const key = `${videoId}/metadata.json`;
	for (let attempt = 1; attempt <= SYNC_ATTEMPTS; attempt++) {
		const stored = await env.subtitles.get(key);
		if (!stored) return true;
		const { tracks } = (await stored.json()) as SubtitleMetadata;
		const fields = subtitleVideoFields(tracks);
		const saved = await patchVideo(new R2Repository<VideoObject>(env.videos), videoId, (fresh) => {
			if (JSON.stringify(fresh.subtitles ?? []) === JSON.stringify(fields.subtitles) && !!fresh.hasSubtitles === fields.hasSubtitles) return false;
			return { ...fields, dateModified: new Date().toISOString() };
		});
		if (saved.status === 'missing') return false;
		if (saved.status !== 'ok') throw new CaptionVersionError(503, 'busy', { reason: `video record ${saved.status}` });
		if ((await env.subtitles.head(key))?.etag === stored.etag) return true;
		await casBackoff(attempt);
	}
	throw new CaptionVersionError(503, 'busy');
}

/** Makes the published version `row` the track players start with. It is a change of what viewers see, so it is finished like one. */
export async function makeDefaultTrack(env: CaptionVersionsEnv, row: Pick<VersionRow, 'id' | 'video_id' | 'language'>): Promise<SubtitleTrack[]> {
	await versionsDb(env)
		.prepare('UPDATE caption_version_counters SET publish_seq = publish_seq + 1 WHERE video_id = ? AND language = ? AND EXISTS (SELECT 1 FROM caption_versions r WHERE r.id = ? AND r.published = 1)')
		.bind(row.video_id, row.language, row.id)
		.run();
	return syncPublished(env, row.video_id, row.language, { makeDefault: true });
}

// --- What people do ------------------------------------------------------------------

async function readyVersion(env: CaptionVersionsEnv, videoId: string, id: string): Promise<{ row: VersionRow; file: CaptionVersionFile }> {
	const row = await versionRow(env, videoId, id);
	if (!row) throw new CaptionVersionError(404, 'version_not_found');
	if (row.state !== 'ready') throw new CaptionVersionError(409, 'version_not_ready');
	const file = await readVersionFile(env.subtitles, row);
	if (!file) throw new CaptionVersionError(404, 'version_not_found');
	return { row, file };
}

export { readyVersion as readVersion };

/** Saves edited cues over `baseVersion`; only this version changes. 409 `draft_conflict` with the current one when it moved on. */
export async function saveVersion(env: CaptionVersionsEnv, videoId: string, id: string, baseVersion: number, cues: CaptionCue[], userId: string): Promise<VersionRow> {
	const { row } = await readyVersion(env, videoId, id);
	const { data, rejected } = await new R2Repository<CaptionVersionFile>(env.subtitles).updateObjectOrReject<number>(captionVersionKey(videoId, row.language, id), (file) => {
		if (file.version !== baseVersion) return { reject: file.version };
		if (JSON.stringify(file.cues) === JSON.stringify(cues)) return false;
		file.cues = cues;
		file.edited = true;
		file.version += 1;
		file.updatedAt = new Date().toISOString();
		file.updatedBy = '';
		return true;
	});
	if (!data) throw new CaptionVersionError(404, 'version_not_found');
	if (rejected !== undefined) throw new CaptionVersionError(409, 'draft_conflict', { version: rejected });
	await mirrorStatement(versionsDb(env), row, data, userId).run();
	const saved = await versionRow(env, videoId, id);
	// Deleted while it was saved: its file must not stay behind
	if (!saved) {
		await forgetVersion(env, row);
		throw new CaptionVersionError(404, 'version_not_found');
	}
	return saved;
}

export interface PublishInput {
	videoId: string;
	id: string;
	/** The save the person is looking at; absent: as it is now (an upload publishes itself) */
	baseVersion?: number;
	userId: string | null;
	makeDefault?: boolean;
	/** Automatic: only while viewers see nothing in the language */
	onlyIfNone?: boolean;
}

/** Makes the version the one viewers see in its language. The one before stays, as a version. */
export async function publishVersion(env: CaptionVersionsEnv, p: PublishInput): Promise<{ row: VersionRow; tracks: SubtitleTrack[] }> {
	const { row, file } = await readyVersion(env, p.videoId, p.id);
	if (p.baseVersion !== undefined && file.version !== p.baseVersion) throw new CaptionVersionError(409, 'draft_conflict', { version: file.version });
	// A WebVTT cue timing line, so a version whose cues are all empty is not published
	if (!(await versionVtt(env.subtitles, row, file)).includes(' --> ')) throw new CaptionVersionError(400, 'draft_empty');
	await env.subtitles.put(captionVersionSnapshotKey(p.videoId, row.language, row.id, file.version), JSON.stringify(file), JSON_FILE);
	const db = versionsDb(env);
	const ready = `EXISTS (SELECT 1 FROM caption_versions r WHERE r.id = ? AND r.state = 'ready')`;
	const none = ' AND NOT EXISTS (SELECT 1 FROM caption_versions o WHERE o.video_id = ? AND o.language = ? AND o.published = 1 AND o.id <> ?)';
	const results = await db.batch(
		publishStatements(
			db,
			{ videoId: p.videoId, language: row.language, id: row.id, version: file.version, by: p.userId, at: new Date().toISOString() },
			p.onlyIfNone ? { sql: ready + none, values: [row.id, p.videoId, row.language, row.id] } : { sql: ready, values: [row.id] },
		),
	);
	const live = changes(results[2] as never) > 0;
	const now = await versionRow(env, p.videoId, p.id);
	if (!now) {
		await forgetVersion(env, row);
		throw new CaptionVersionError(404, 'version_not_found');
	}
	if (!live && !p.onlyIfNone) throw new CaptionVersionError(404, 'version_not_found');
	const tracks = await syncPublished(env, p.videoId, row.language, { makeDefault: live && p.makeDefault });
	return { row: (await versionRow(env, p.videoId, p.id)) ?? now, tracks };
}

/** Takes the version down: viewers have none in the language, the version stays. One that is not published stays as it is. */
export async function unpublishVersion(env: CaptionVersionsEnv, videoId: string, id: string): Promise<{ row: VersionRow; tracks: SubtitleTrack[] }> {
	const row = await versionRow(env, videoId, id);
	if (!row) throw new CaptionVersionError(404, 'version_not_found');
	const db = versionsDb(env);
	await db.batch([
		db
			.prepare('UPDATE caption_version_counters SET publish_seq = publish_seq + 1 WHERE video_id = ? AND language = ? AND EXISTS (SELECT 1 FROM caption_versions r WHERE r.id = ? AND r.published = 1)')
			.bind(videoId, row.language, id),
		db.prepare('UPDATE caption_versions SET published = 0 WHERE id = ? AND published = 1').bind(id),
	]);
	const tracks = await syncPublished(env, videoId, row.language);
	return { row: (await versionRow(env, videoId, id)) ?? { ...row, published: 0 }, tracks };
}

async function listKeys(bucket: R2Bucket, prefix: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
		keys.push(...page.objects.map((o) => o.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return keys;
}

/** A deleted version whose files may still be there (`caption_version_deletions`). */
export interface VersionDeletion {
	version_id: string;
	video_id: string;
	language: string;
	legacy: number;
}

/**
 * Removes the text of a deleted version, and then the note that it is to be removed. Again as often as
 * needed: every part of it may be done already.
 */
export async function finishDeletion(env: Pick<CaptionVersionsEnv, 'SEARCH_DB' | 'subtitles'>, d: VersionDeletion): Promise<void> {
	const db = versionsDb(env);
	const [same, others] = await db.batch([
		db.prepare('SELECT 1 AS found FROM caption_versions WHERE id = ?').bind(d.version_id),
		db.prepare('SELECT 1 AS found FROM caption_versions WHERE video_id = ? AND language = ? AND legacy_ref IS NOT NULL LIMIT 1').bind(d.video_id, d.language),
	]);
	if (!same!.results.length) {
		const row = { id: d.version_id, video_id: d.video_id, language: d.language };
		await env.subtitles.delete([captionVersionKey(row.video_id, row.language, row.id), ...(await listKeys(env.subtitles, captionVersionFolder(row.video_id, row.language, row.id)))]);
		// The older draft it was made from goes with the last version made from that language's drafts. One written again since is not that draft
		if (Number(d.legacy) === 1 && !others!.results.length) {
			const draft = captionDraftKey(d.video_id, d.language);
			const held = await env.subtitles.head(draft);
			if (!held || held.customMetadata?.[DRAFT_ADOPTED] === '1') await env.subtitles.delete([draft, ...(await listKeys(env.subtitles, `${captionDraftsPrefix(d.video_id)}${d.language}/`))]);
		}
	}
	await db.prepare('DELETE FROM caption_version_deletions WHERE version_id = ?').bind(d.version_id).run();
}

const deletionOf = (env: Pick<CaptionVersionsEnv, 'SEARCH_DB'>, id: string) => versionsDb(env).prepare('SELECT version_id, video_id, language, legacy FROM caption_version_deletions WHERE version_id = ?').bind(id).first<VersionDeletion>();

/** Removes the files now, or leaves them to the queue: the version is gone for everybody either way. */
async function finishOrQueue(env: CaptionVersionsEnv, d: VersionDeletion | null): Promise<void> {
	if (!d) return;
	try {
		await finishDeletion(env, d);
	} catch (error) {
		logger.warn('[CaptionVersions] The files of a deleted version are left to the queue', { videoId: d.video_id, versionId: d.version_id, error: error instanceof Error ? error.message : String(error) });
		await kickCaptionChanges(env);
	}
}

/** Deletes the row where `only` holds, with a note that its files go too. False when it did not hold. */
async function removeVersion(env: CaptionVersionsEnv, id: string, only: string): Promise<boolean> {
	const db = versionsDb(env);
	const [, gone] = await db.batch([
		db
			.prepare(
				`INSERT OR IGNORE INTO caption_version_deletions (version_id, video_id, language, legacy, created_at)
				 SELECT id, video_id, language, legacy_ref IS NOT NULL, ? FROM caption_versions WHERE id = ? AND ${only}`,
			)
			.bind(new Date().toISOString(), id),
		db.prepare(`DELETE FROM caption_versions WHERE id = ? AND ${only}`).bind(id),
	]);
	if (changes(gone as never) === 0) return false;
	await finishOrQueue(env, await deletionOf(env, id));
	return true;
}

/** Files written for a version that is not there (any more). */
export async function forgetVersion(env: CaptionVersionsEnv, row: Pick<VersionRow, 'id' | 'video_id' | 'language'>): Promise<void> {
	await versionsDb(env)
		.prepare('INSERT OR IGNORE INTO caption_version_deletions (version_id, video_id, language, legacy, created_at) VALUES (?, ?, ?, 0, ?)')
		.bind(row.id, row.video_id, row.language, new Date().toISOString())
		.run();
	await finishOrQueue(env, await deletionOf(env, row.id));
}

/** Deletes one version for good. The published one is refused (409 `version_published`); translations made from it stay. */
export async function deleteVersion(env: CaptionVersionsEnv, videoId: string, id: string): Promise<void> {
	const row = await versionRow(env, videoId, id);
	if (!row) {
		// Deleted, but its files were not all removed: asked again, it goes on
		const begun = await deletionOf(env, id);
		if (begun?.video_id !== videoId) throw new CaptionVersionError(404, 'version_not_found');
		return finishOrQueue(env, begun);
	}
	if (await removeVersion(env, id, "published = 0 AND state <> 'in_progress'")) return;
	const now = await versionRow(env, videoId, id);
	if (now) throw new CaptionVersionError(409, Number(now.published) === 1 ? 'version_published' : 'version_in_progress');
}

/** The rows of a video deleted for good (its files go with its folder). */
export async function deleteVersionRows(db: Pick<D1Database, 'prepare'>, videoId: string): Promise<void> {
	await db.prepare('DELETE FROM caption_versions WHERE video_id = ?').bind(videoId).run();
	await db.prepare('DELETE FROM caption_version_counters WHERE video_id = ?').bind(videoId).run();
	await db.prepare('DELETE FROM caption_version_deletions WHERE video_id = ?').bind(videoId).run();
}

// --- New versions -------------------------------------------------------------------

/** The file of a version from cues that did not come from our speech-to-text. It names no person: the row does. `on_device`: words the channel sent us, never "heard" (kids-check.ts). */
export function versionFile(d: { videoId: string; id: string; language: string; cues: CaptionCue[]; at: string; version?: number; edited?: boolean } & Partial<Pick<CaptionDraft, 'kind' | 'origin' | 'machine' | 'sourceLanguage'>>): CaptionVersionFile {
	return {
		v: 1,
		versionId: d.id,
		videoId: d.videoId,
		language: d.language,
		version: d.version ?? 1,
		kind: d.kind ?? 'source',
		origin: d.origin ?? 'on_device',
		edited: d.edited ?? false,
		...(d.machine ? { machine: d.machine } : {}),
		...(d.sourceLanguage ? { sourceLanguage: d.sourceLanguage } : {}),
		cues: d.cues,
		createdAt: d.at,
		updatedAt: d.at,
		updatedBy: '',
	};
}

export async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The same for the same WebVTT text, whatever its line ends. */
export const captionTextHash = (vtt: string): Promise<string> => sha256Hex(vtt.replace(/\r\n?/g, '\n').trim());

/**
 * An uploaded or imported file becomes a version. `file` is the WebVTT made from it, served exactly
 * as it is until somebody edits the version. With `once`, the same text already added this way is
 * that version again (an import that is tried again); `requestKey` says so for one import, whatever
 * its text.
 */
export async function addFileVersion(
	env: CaptionVersionsEnv,
	d: { videoId: string; language: string; kind: 'upload' | 'import'; vtt: string; original: string; format: string; label?: string; userId: string | null; once?: boolean; requestKey?: string },
	now = new Date(),
): Promise<VersionRow> {
	const db = versionsDb(env);
	const hash = await captionTextHash(d.vtt);
	if (d.requestKey) {
		const before = await db.prepare('SELECT * FROM caption_versions WHERE request_key = ? AND video_id = ?').bind(d.requestKey, d.videoId).first<VersionRow>();
		if (before) return before;
	}
	if (d.once) {
		const before = await db
			.prepare("SELECT * FROM caption_versions WHERE video_id = ? AND language = ? AND content_hash = ? AND kind IN ('upload', 'import') ORDER BY number LIMIT 1")
			.bind(d.videoId, d.language, hash)
			.first<VersionRow>();
		if (before) return before;
	}
	const at = now.toISOString();
	const id = captionVersionId(now.getTime());
	const file = versionFile({ videoId: d.videoId, id, language: d.language, cues: captionCuesFromVtt(d.vtt), at });
	await Promise.all([
		env.subtitles.put(captionVersionVttKey(d.videoId, d.language, id), d.vtt, { httpMetadata: { contentType: 'text/vtt' } }),
		env.subtitles.put(captionVersionOriginalKey(d.videoId, d.language, id, d.format), d.original, { httpMetadata: { contentType: 'text/plain' } }),
		env.subtitles.put(captionVersionKey(d.videoId, d.language, id), JSON.stringify(file), JSON_FILE),
	]);
	await db.batch(
		insertVersion(db, {
			id,
			video_id: d.videoId,
			language: d.language,
			kind: d.kind,
			state: 'ready',
			label: d.label ?? null,
			request_key: d.requestKey ?? null,
			created_by: d.userId,
			created_at: at,
			file_format: d.format,
			raw_version: 1,
			content_hash: hash,
			...mirror(file),
		}),
	);
	const row = await versionRow(env, d.videoId, id);
	if (row) return row;
	// The same import at the same moment made it
	const other = d.requestKey ? await db.prepare('SELECT * FROM caption_versions WHERE request_key = ? AND video_id = ?').bind(d.requestKey, d.videoId).first<VersionRow>() : null;
	await forgetVersion(env, { id, video_id: d.videoId, language: d.language });
	if (!other) throw new CaptionVersionError(503, 'busy');
	return other;
}

// --- Runs ----------------------------------------------------------------------------

/**
 * A run's version has its text: it is ready. False when there is no text yet. Whoever says so first
 * wins, and saying it again changes nothing.
 */
export async function completeVersion(env: Pick<CaptionVersionsEnv, 'SEARCH_DB' | 'subtitles'>, row: VersionRow): Promise<boolean> {
	const file = await readVersionFile(env.subtitles, row);
	if (!file) return false;
	const m = mirror(file);
	const db = versionsDb(env);
	await db
		.prepare(
			`UPDATE caption_versions SET state = 'ready', error = NULL, edit_version = ?, edited = ?, cues = ?, pending_quran = ?, lines_needing_review = ?, updated_at = ?,
			 provider = COALESCE(?, provider), model = COALESCE(?, model) WHERE id = ? AND state <> 'ready'`,
		)
		.bind(m.edit_version, m.edited, m.cues, m.pending_quran, m.lines_needing_review, file.updatedAt, file.machine?.provider ?? null, file.machine?.model ?? null, row.id)
		.run();
	return true;
}

/** `row`'s run has a job, and it is not one of `statuses` now: whoever read the job before may be late. */
const jobIsNot = (...statuses: CaptionJobStatus[]) =>
	`EXISTS (SELECT 1 FROM caption_jobs j WHERE j.id = caption_versions.job_id AND j.status NOT IN (${statuses.map((s) => `'${s}'`).join(', ')}))`;

/** A run that failed, unless it was started again meanwhile. */
export async function failVersion(env: Pick<CaptionVersionsEnv, 'SEARCH_DB'>, id: string, error: string, at = new Date().toISOString()): Promise<void> {
	await versionsDb(env).prepare(`UPDATE caption_versions SET state = 'failed', error = ?, updated_at = ? WHERE id = ? AND state = 'in_progress' AND NOT ${jobIsNot('failed')}`).bind(error, at, id).run();
}

/** A canceled run leaves no version. Nothing happens while its job is there and not canceled. */
export async function dropRunVersion(env: CaptionVersionsEnv, row: Pick<VersionRow, 'id' | 'video_id' | 'language'>): Promise<void> {
	await removeVersion(env, row.id, `state <> 'ready' AND NOT ${jobIsNot('cancelled')}`);
}

// --- For the API --------------------------------------------------------------------------

/** The people's names (never an email): current profile names, nobody who is gone. */
export async function creatorNames(env: Pick<CaptionVersionsEnv, 'profiles'>, ids: Array<string | null>): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	await Promise.all(
		[...new Set(ids)].map(async (id) => {
			if (!id || !env.profiles) return;
			try {
				const profile = (await (await env.profiles.get(id))?.json()) as (NameFields & { isDeleted?: boolean; erasedAt?: string }) | undefined;
				const name = profile && !profile.isDeleted && !profile.erasedAt ? resolveDisplayName(profile) : '';
				if (name && !name.includes('@')) names.set(id, name);
			} catch (error) {
				logger.warn('[CaptionVersions] A profile could not be read', { error: error instanceof Error ? error.message : String(error) });
			}
		}),
	);
	return names;
}

export function toVersion(row: VersionRow, names: ReadonlyMap<string, string>): CaptionVersion {
	const name = row.created_by ? names.get(row.created_by) : undefined;
	return {
		id: row.id,
		number: Number(row.number),
		videoId: row.video_id,
		language: row.language,
		kind: row.kind,
		version: Number(row.edit_version),
		state: row.state,
		...(row.state === 'failed' ? { error: row.error ?? 'failed' } : {}),
		edited: Number(row.edited) === 1,
		cues: Number(row.cues),
		pendingQuran: Number(row.pending_quran),
		linesNeedingReview: Number(row.lines_needing_review),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		...(row.created_by && name ? { createdBy: { id: row.created_by, name } } : {}),
		...(row.job_id ? { jobId: row.job_id } : {}),
		...(row.source_version_id ? { sourceVersionId: row.source_version_id } : {}),
		...(row.source_language ? { sourceLanguage: row.source_language } : {}),
		...(row.source_number ? { sourceNumber: Number(row.source_number) } : {}),
		published: Number(row.published) === 1,
		...(Number(row.published) === 1 ? { publishedAt: row.published_at ?? row.updated_at, publishedVersion: Number(row.published_version) } : {}),
	};
}

export async function describeVersion(env: Pick<CaptionVersionsEnv, 'profiles'>, row: VersionRow): Promise<CaptionVersion> {
	return toVersion(row, await creatorNames(env, [row.created_by]));
}

/** The version the by-language draft endpoints work on: the newest that viewers do not see, else the newest. */
export function currentVersion(rows: readonly VersionRow[], language: string): VersionRow | undefined {
	const own = rows.filter((r) => r.state === 'ready' && sameLanguage(r.language, language)).sort((a, b) => b.number - a.number);
	return own.find((r) => !Number(r.published)) ?? own[0];
}
