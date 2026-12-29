/**
 * What a video had before caption versions, and what a worker of the release before still writes
 * while a deploy is under way, become versions here (versions.ts). Every read and write of a video's
 * versions starts with ensureVersions, so nobody runs a migration and no video waits for one:
 *
 * - its draft of a language (`drafts/<lang>.json`), and its live tracks. A draft that is live is one
 *   version; a language with two live tracks keeps the one viewers get by default, the other becomes
 *   an ordinary version;
 * - the runs that were at work when this release went out;
 * - a run's draft written to the old place by the processor of the release before.
 *
 * It may run twice, at the same moment, or stop anywhere: ids are made from what is adopted, the text
 * is written before the row, the row and what is published change in one database step that only the
 * first writer gets to do, and only then the files viewers get. Until then those are the old ones.
 *
 * The old draft file stays, marked `adopted`, for a translation that is still reading it. Whoever
 * writes it again drops the mark, and that text becomes a version too. The other old files are removed
 * by the queue an hour later (oldFiles.ts).
 */
import {
	captionClaimsPrefix,
	captionCuesFromVtt,
	captionDraftKey,
	captionDraftVersionKey,
	captionLanguageKey,
	captionDraftsPrefix,
	captionVersionId,
	captionVersionKey,
	captionVersionOriginalKey,
	captionVersionSnapshotKey,
	captionVersionVttKey,
	isCaptionJobActive,
	publishedSubtitleTrack,
	subtitleTrackKey,
	subtitleTrackSource,
	unadoptedDraftFiles,
	withStorageRetry,
	type CaptionClaimState,
	type CaptionDraft,
	type CaptionJobStatus,
	type CaptionVersionKind,
	type SubtitleMetadata,
	type SubtitleTrack,
	type VideoObject,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import R2Repository, { CREATE_ONLY } from '../r2Repo';
import { fileMark, keptOldFile } from './oldFiles';
import { SubtitleService } from '../subtitles';
import {
	DRAFT_ADOPTED,
	completeVersion,
	dropRunVersion,
	failVersion,
	insertVersion,
	publishStatements,
	syncPublished,
	versionCounts,
	versionFile,
	versionsDb,
	type CaptionVersionsEnv,
	type NewVersion,
	type VersionRow,
} from './versions';

/** A claim nobody finished in this time never will be (the processor retries for about 15 minutes). */
export const CLAIM_STALE_MS = 30 * 60_000;

const JSON_FILE = { httpMetadata: { contentType: 'application/json' } };

export interface JobFacts {
	id: string;
	video_id: string;
	kind: 'transcribe' | 'translate';
	language: string;
	source_language: string | null;
	requested_by: string;
	status: CaptionJobStatus;
	error: string | null;
	provider: string;
	model: string;
	created_at: string;
	version_id: string | null;
}
const JOB_FACTS = 'id, video_id, kind, language, source_language, requested_by, status, error, provider, model, created_at, version_id';

/** Who made it; nobody for a run the platform started (`system:auto-captions`) or an erased account. */
export const versionAuthor = (id: string | null | undefined) => (id && !id.startsWith('system:') && id !== 'erased-user' ? id : null);

const draftKind = (draft: CaptionDraft): CaptionVersionKind =>
	draft.kind === 'translation' ? 'translate' : draft.origin === 'on_device' ? 'device' : draft.origin === 'review_transcript' ? 'review' : 'transcribe';

const draftRef = (draft: CaptionDraft) => `draft|${draft.createdAt}|${draft.machine?.jobId ?? ''}|${draft.version}|${draft.updatedAt}`;
const trackRef = (track: SubtitleTrack) => `track|${track.id}|${track.uploadedAt}`;

async function idFor(videoId: string, language: string, ref: string, at: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${videoId}|${language.toLowerCase()}|${ref}`));
	return captionVersionId(Date.parse(at) || 0, new Uint8Array(digest));
}

interface Adopted {
	row: NewVersion;
	file: CaptionDraft;
	/** The text viewers have now, and which save it is */
	published?: { version: number; at: string; by: string | null; file: CaptionDraft };
	vtt?: string;
	original?: { text: string; format: string };
	/** The old files whose text this is, each with the write of it that was read */
	old?: Array<{ key: string; mark: string }>;
}

async function fromDraft(draft: CaptionDraft, live: { track: SubtitleTrack; file: CaptionDraft } | undefined, rows: readonly VersionRow[]): Promise<Adopted> {
	const ref = draftRef(draft);
	const id = await idFor(draft.videoId, draft.language, ref, draft.createdAt);
	return {
		row: {
			id,
			video_id: draft.videoId,
			language: draft.language,
			kind: draftKind(draft),
			state: 'ready',
			label: live?.track.label ?? null,
			source_language: draft.kind === 'translation' ? (draft.sourceLanguage ?? null) : null,
			// A run has one version. An older worker's edit of it since is another one, of no run
			job_id: rows.some((r) => r.job_id && r.job_id === draft.machine?.jobId) ? null : (draft.machine?.jobId ?? null),
			provider: draft.machine?.provider ?? null,
			model: draft.machine?.model ?? null,
			created_by: versionAuthor(draft.updatedBy),
			created_at: draft.createdAt,
			updated_by: versionAuthor(draft.updatedBy),
			updated_at: draft.updatedAt,
			legacy_ref: ref,
			...versionCounts(draft),
		},
		file: draft,
		...(live ? { published: { version: live.track.version!, at: live.track.uploadedAt, by: versionAuthor(live.track.uploadedBy), file: live.file } } : {}),
	};
}

async function fromTrack(bucket: R2Bucket, videoId: string, track: SubtitleTrack, live: boolean): Promise<Adopted | null> {
	const object = await bucket.get(subtitleTrackKey(videoId, track));
	const vtt = object ? await object.text() : '';
	const creator = subtitleTrackSource(track) === 'creator';
	const at = track.uploadedAt || new Date(0).toISOString();
	const ref = trackRef(track);
	const id = await idFor(videoId, track.language, ref, at);
	const version = !creator && Number.isInteger(track.version) && track.version! >= 1 ? track.version! : 1;
	const kept = creator ? null : await bucket.get(captionDraftVersionKey(videoId, track.language, version));
	const draft = kept && track.version ? ((await kept.json()) as CaptionDraft) : null;
	if (!vtt && !draft) return null;
	const translated = !creator && !!track.machineTranslation;
	const file: CaptionDraft =
		draft ??
		versionFile({
			videoId,
			id,
			language: track.language,
			cues: captionCuesFromVtt(vtt),
			at,
			version,
			edited: track.origin === 'machine_edited',
			kind: translated ? 'translation' : 'source',
			origin: creator ? 'on_device' : (track.draftOrigin ?? (translated ? 'translation' : 'transcription')),
			...(translated && track.sourceLanguage ? { sourceLanguage: track.sourceLanguage } : {}),
		});
	const kind: CaptionVersionKind = creator ? (object?.customMetadata?.importOperation ? 'import' : 'upload') : draftKind(file);
	const original = creator && track.format ? await bucket.get(`${videoId}/original/${track.language}.${track.format}`) : null;
	const old = [object, original].flatMap((o) => (o ? [{ key: o.key, mark: fileMark(o) }] : []));
	return {
		row: {
			id,
			video_id: videoId,
			language: track.language,
			kind,
			state: 'ready',
			label: track.label ?? null,
			source_language: translated ? (track.sourceLanguage ?? null) : null,
			provider: file.machine?.provider ?? null,
			model: file.machine?.model ?? null,
			created_by: versionAuthor(track.uploadedBy),
			created_at: at,
			updated_by: versionAuthor(track.uploadedBy),
			updated_at: at,
			file_format: creator ? (track.format ?? 'vtt') : null,
			// The very text viewers have, whatever a renderer of today would make of its cues
			raw_version: vtt ? version : null,
			legacy_ref: ref,
			...versionCounts(file),
			edit_version: version,
		},
		file: { ...file, version },
		old,
		...(vtt ? { vtt } : {}),
		...(original ? { original: { text: await original.text(), format: track.format } } : {}),
		...(live ? { published: { version, at, by: versionAuthor(track.uploadedBy), file: { ...file, version } } } : {}),
	};
}

/** Writes the texts, then the rows and what is published in one step. */
async function store(env: CaptionVersionsEnv, adopted: Adopted[]): Promise<void> {
	const db = versionsDb(env);
	const runner = crypto.randomUUID();
	const at = new Date().toISOString();
	for (const a of adopted) {
		const { id, video_id: videoId, language } = a.row;
		// Somebody may have made this version from an earlier write of the same file: then this one is not kept in it
		const put = async (key: string, text: string, contentType: string) => {
			if (await env.subtitles.put(key, text, { httpMetadata: { contentType }, onlyIf: CREATE_ONLY })) return;
			if (contentType !== 'application/json' && (await (await env.subtitles.get(key))?.text()) !== text) a.old = [];
		};
		const stored = { ...a.file, versionId: id, updatedBy: '' };
		// The older draft said itself what was published; here the row does
		delete stored.publishedVersion;
		delete stored.publishedAt;
		await Promise.all([
			put(captionVersionKey(videoId, language, id), JSON.stringify(stored), 'application/json'),
			...(a.published ? [put(captionVersionSnapshotKey(videoId, language, id, a.published.version), JSON.stringify({ ...a.published.file, updatedBy: '' }), 'application/json')] : []),
			...(a.vtt ? [put(captionVersionVttKey(videoId, language, id), a.vtt, 'text/vtt')] : []),
			...(a.original ? [put(captionVersionOriginalKey(videoId, language, id, a.original.format), a.original.text, 'text/plain')] : []),
		]);
	}
	const mine = (id: string) => ({ sql: 'EXISTS (SELECT 1 FROM caption_versions r WHERE r.id = ? AND r.adopted_by = ?)', values: [id, runner] });
	await db.batch(
		adopted.flatMap((a) => [
			...insertVersion(db, { ...a.row, adopted_by: runner }),
			...(a.row.job_id ? [db.prepare('UPDATE caption_jobs SET version_id = ?1 WHERE id = ?2 AND version_id IS NULL AND EXISTS (SELECT 1 FROM caption_versions WHERE id = ?1 AND job_id = ?2)').bind(a.row.id, a.row.job_id)] : []),
			...(a.published
				? publishStatements(db, { videoId: a.row.video_id, language: a.row.language, id: a.row.id, version: a.published.version, by: a.published.by, at: a.published.at || at }, mine(a.row.id))
				: []),
			...(a.old ?? []).map((o) => keptOldFile(db, a.row.video_id, a.row.language, o.key, o.mark)),
		]),
	);
}

/** The same without who saved it: that is on the version's row now, where an account erasure finds it. */
const unnamed = (text: string) => JSON.stringify({ ...(JSON.parse(text) as CaptionDraft), updatedBy: '' });

/** Marks the draft file as adopted, unless it was written again meanwhile; it and its published saves name nobody any more. */
async function markAdopted(bucket: R2Bucket, key: string, text: string, etag: string): Promise<void> {
	const saves = await bucket.list({ prefix: `${key.slice(0, -'.json'.length)}/` });
	for (const { key: save } of saves.objects) {
		const object = await bucket.get(save);
		const held = await object?.text();
		if (held && (JSON.parse(held) as CaptionDraft).updatedBy) await bucket.put(save, unnamed(held), { ...JSON_FILE, onlyIf: { etagMatches: object!.etag } });
	}
	await bucket.put(key, unnamed(text), { ...JSON_FILE, customMetadata: { [DRAFT_ADOPTED]: '1' }, onlyIf: { etagMatches: etag } });
}

/**
 * A run's draft the processor of the release before wrote to the old place: it is that run's version.
 * `draft` names its job, or it is the transcript of the oldest claim that waits in the language.
 */
async function giveToRun(env: CaptionVersionsEnv, rows: readonly VersionRow[], draft: CaptionDraft): Promise<boolean> {
	const jobId = draft.machine?.jobId;
	const kind = draftKind(draft);
	const row = jobId
		? rows.find((r) => r.job_id === jobId)
		: [...rows].reverse().find((r) => !r.job_id && r.state === 'in_progress' && r.kind === kind && r.language.toLowerCase() === draft.language.toLowerCase() && r.created_at <= draft.createdAt);
	if (!row) return false;
	// The run's version has its text: this is an edit made in the old place since, a version of its own
	if (row.state === 'ready') return false;
	const file = { ...draft, versionId: row.id, updatedBy: '' };
	delete file.publishedVersion;
	delete file.publishedAt;
	await env.subtitles.put(captionVersionKey(row.video_id, row.language, row.id), JSON.stringify(file), { ...JSON_FILE, onlyIf: CREATE_ONLY });
	await completeVersion(env, row);
	return true;
}

/** Reads the run's text, from the version's own place or from where the release before wrote it. False: there is none yet. */
export async function collectRun(env: CaptionVersionsEnv, row: VersionRow): Promise<boolean> {
	if (await env.subtitles.head(captionVersionKey(row.video_id, row.language, row.id))) return true;
	const key = captionDraftKey(row.video_id, row.language);
	const object = await env.subtitles.get(key);
	if (!object) return false;
	const text = await object.text();
	const draft = JSON.parse(text) as CaptionDraft;
	if (!row.job_id || draft.machine?.jobId !== row.job_id) return false;
	await env.subtitles.put(captionVersionKey(row.video_id, row.language, row.id), JSON.stringify({ ...draft, versionId: row.id, updatedBy: '' }), { ...JSON_FILE, onlyIf: CREATE_ONLY });
	await markAdopted(env.subtitles, key, text, object.etag);
	return true;
}

/** Statements that give a run from before versions its version. */
export function attachRun(db: D1Database, job: JobFacts, id = captionVersionId(Date.parse(job.created_at) || Date.now())): D1PreparedStatement[] {
	return [
		...insertVersion(db, {
			id,
			video_id: job.video_id,
			language: job.language,
			kind: job.kind,
			state: 'in_progress',
			source_language: job.kind === 'translate' ? job.source_language : null,
			job_id: job.id,
			provider: job.provider,
			model: job.model,
			created_by: versionAuthor(job.requested_by),
			created_at: job.created_at,
		}),
		db.prepare('UPDATE caption_jobs SET version_id = (SELECT id FROM caption_versions WHERE job_id = ?) WHERE id = ? AND version_id IS NULL').bind(job.id, job.id),
	];
}

/** What became of the runs whose versions still wait. */
async function settleRuns(env: CaptionVersionsEnv, rows: readonly VersionRow[], jobs: ReadonlyMap<string, JobFacts>, now: number): Promise<boolean> {
	let changed = false;
	for (const row of rows) {
		if (row.state === 'ready') continue;
		if (row.job_id) {
			const job = jobs.get(row.job_id);
			if (row.state === 'failed' || (job && isCaptionJobActive(job.status))) continue;
			if (job?.status === 'ready' && (await collectRun(env, row)) && (await completeVersion(env, row))) changed = true;
			else if (job?.status === 'failed') {
				await failVersion(env, row.id, job.error ?? 'failed');
				changed = true;
			} else if (!job || job.status === 'cancelled') {
				await dropRunVersion(env, row);
				changed = true;
			}
			continue;
		}
		// On-device and review transcripts have no job: their text, or the claim's failure, says it
		if (await completeVersion(env, row)) {
			changed = true;
			continue;
		}
		if (row.state === 'failed') continue;
		const states = await Promise.all(
			[row.id, row.language].map(async (name) => (await (await env.subtitles.get(`${captionClaimsPrefix(row.video_id)}${name}.json`))?.json()) as (CaptionClaimState & { versionId?: string }) | undefined),
		);
		const failed = states.find((s, i) => s?.status === 'failed' && (i === 0 || s.requestedAt === row.created_at));
		// Queued again since (recover-transcripts.ts, or an admin's Retry): it waits from then on
		const since = states[0]?.status === 'queued' && states[0].requestedAt > row.created_at ? states[0].requestedAt : row.created_at;
		if (failed || now - Date.parse(since) > CLAIM_STALE_MS) {
			await failVersion(env, row.id, failed?.error ?? 'failed');
			changed = true;
		}
	}
	return changed;
}

/** Reads of the caption store, a transient R2 failure tried again: everything a video's captions do starts here. */
function steadyReads(bucket: R2Bucket): R2Bucket {
	return {
		get: (key: string) => withStorageRetry('get', () => bucket.get(key)),
		head: (key: string) => withStorageRetry('head', () => bucket.head(key)),
		list: (options?: R2ListOptions) => withStorageRetry('list', () => bucket.list(options)),
		put: bucket.put.bind(bucket),
		delete: bucket.delete.bind(bucket),
	} as unknown as R2Bucket;
}

/** A draft as stored; what an old one may lack is filled in, so one odd file never stands in the way of the rest. */
function readLegacyDraft(text: string, videoId: string, key: string, storedAt: Date | undefined): CaptionDraft | null {
	let draft: Partial<CaptionDraft> | null;
	try {
		draft = JSON.parse(text) as Partial<CaptionDraft> | null;
	} catch {
		return null;
	}
	if (!draft || typeof draft !== 'object') return null;
	const at = draft.createdAt ?? draft.updatedAt ?? (storedAt ?? new Date(0)).toISOString();
	return {
		...(draft as CaptionDraft),
		videoId,
		language: draft.language ?? key.slice(captionDraftsPrefix(videoId).length, -'.json'.length),
		version: Number.isInteger(draft.version) && draft.version! >= 1 ? draft.version! : 1,
		cues: Array.isArray(draft.cues) ? draft.cues : [],
		createdAt: at,
		updatedAt: draft.updatedAt ?? at,
		updatedBy: draft.updatedBy ?? '',
	};
}

/** The video's versions, newest first, after everything it had before is one. */
export async function ensureVersions(given: CaptionVersionsEnv, videoId: string, now = Date.now()): Promise<VersionRow[]> {
	const env = { ...given, subtitles: steadyReads(given.subtitles) };
	const db = versionsDb(env);
	const bucket = env.subtitles;
	// The versions and the jobs of their runs, always of one moment: a run that started between two reads must not look like one without a job
	const read = () => db.batch([
		db.prepare('SELECT * FROM caption_versions WHERE video_id = ? ORDER BY created_at DESC, number DESC').bind(videoId),
		db.prepare('SELECT language, publish_seq, synced_seq FROM caption_version_counters WHERE video_id = ?').bind(videoId),
		db
			.prepare(
				`SELECT ${JOB_FACTS} FROM caption_jobs WHERE video_id = ?1 AND kids_media IS NULL AND ((version_id IS NULL AND status NOT IN ('ready', 'failed', 'cancelled'))
				 OR id IN (SELECT job_id FROM caption_versions WHERE video_id = ?1 AND state = 'in_progress' AND job_id IS NOT NULL))`,
			)
			.bind(videoId),
	]);
	const [found, drafts, metadataObject] = await Promise.all([
		read(),
		unadoptedDraftFiles(bucket as never, videoId),
		bucket.get(`${videoId}/metadata.json`),
	]);
	let rows = found[0]!.results as VersionRow[];
	const counters = found[1]!.results as Array<{ language: string; publish_seq: number; synced_seq: number }>;
	let jobs = found[2]!.results as JobFacts[];
	const reread = async () => {
		const again = await read();
		rows = again[0]!.results as VersionRow[];
		jobs = again[2]!.results as JobFacts[];
	};

	const unattached = jobs.filter((j) => !j.version_id);
	if (unattached.length) {
		await db.batch(unattached.flatMap((j) => attachRun(db, j)));
		await reread();
	}

	let metadata = metadataObject ? ((await metadataObject.json()) as SubtitleMetadata) : null;
	if (!metadata && !rows.length) {
		// Tracks from before the metadata file are only on the video record
		const video = await new R2Repository<VideoObject>(env.videos).getObject(videoId);
		if (video?.subtitles?.length) {
			metadata = await new R2Repository<SubtitleMetadata>(bucket).updateObject(`${videoId}/metadata.json`, () => true, { initial: () => new SubtitleService().createMetadata(videoId, video.subtitles!) });
		}
	}
	const tracks = metadata?.tracks ?? [];

	// By language: what is not a version yet
	const work = new Map<string, { drafts: Array<{ key: string; draft: CaptionDraft; text: string; etag: string }>; tracks: SubtitleTrack[] }>();
	const of = (language: string) => {
		const key = language.toLowerCase();
		if (!work.has(key)) work.set(key, { drafts: [], tracks: [] });
		return work.get(key)!;
	};
	for (const { key } of drafts) {
		const object = await bucket.get(key);
		if (!object) continue;
		const text = await object.text();
		const draft = readLegacyDraft(text, videoId, key, object.uploaded);
		if (!draft) {
			logger.error('[CaptionVersions] A caption draft could not be read; it stays where it is', { key });
			continue;
		}
		if (await giveToRun(env, rows, draft)) {
			await markAdopted(bucket, key, text, object.etag);
			await reread();
			continue;
		}
		of(draft.language).drafts.push({ key, draft, text, etag: object.etag });
	}
	for (const track of tracks) if (!track.versionId) of(track.language).tracks.push(track);

	for (const [language, w] of work) {
		const live = publishedSubtitleTrack(tracks, language);
		const adopted: Adopted[] = [];
		const left = new Set(w.tracks);
		for (const { draft } of w.drafts) {
			// The draft whose published save is this track: one version
			const track = w.tracks.find((t) => subtitleTrackSource(t) === 'machine' && !!t.version && t.version === draft.publishedVersion);
			const publishedFiles: NonNullable<Adopted['old']> = [];
			let liveOf: { track: SubtitleTrack; file: CaptionDraft } | undefined;
			if (track) {
				const kept = draft.version === track.version ? draft : ((await (await bucket.get(captionDraftVersionKey(videoId, draft.language, track.version!)))?.json()) as CaptionDraft | undefined);
				if (kept) {
					left.delete(track);
					// Written from the save that is kept here
					const written = await bucket.head(subtitleTrackKey(videoId, track));
					if (written) publishedFiles.push({ key: written.key, mark: fileMark(written) });
					if (track === live) liveOf = { track, file: kept };
				}
			}
			adopted.push({ ...(await fromDraft(draft, liveOf, rows)), old: publishedFiles });
		}
		for (const track of left) {
			const made = await fromTrack(bucket, videoId, track, track === live);
			if (made) adopted.push(made);
			else logger.warn('[CaptionVersions] A live track has no file; it is taken off the list', { videoId, language });
		}
		// Numbered in the order they were made
		adopted.sort((a, b) => a.row.created_at.localeCompare(b.row.created_at));
		if (adopted.length) await store(env, adopted);
		if (w.tracks.length) await syncPublished(env, videoId, live?.language ?? language);
		for (const d of w.drafts) await markAdopted(bucket, d.key, d.text, d.etag);
		logger.info('[CaptionVersions] Older captions became versions', { videoId, language, versions: adopted.length });
	}
	if (work.size) await reread();

	// A swap whose files or video record were not all written (its request died half way) is finished here. The
	// versions are what they are while storage does not take it: the queue goes on with it (finish-changes.ts)
	let mended = false;
	for (const c of counters) {
		if (Number(c.publish_seq) <= Number(c.synced_seq) || work.has(c.language.toLowerCase())) continue;
		mended = true;
		await syncPublished(env, videoId, c.language, { repair: true }).catch((error: unknown) =>
			logger.warn('[CaptionVersions] A swap is still not finished', { videoId, language: c.language, error: error instanceof Error ? error.message : String(error) }),
		);
	}

	if (await settleRuns(env, rows, new Map(jobs.map((j) => [j.id, j])), now) || mended) await reread();
	return rows;
}

/**
 * True when the video has any captions (in `language`), as versions or from before them; `alsoWaiting`:
 * or an on-device or review transcript on its way. Reads only: for the runs nobody picked the video for.
 */
export async function hasCaptions(env: Pick<CaptionVersionsEnv, 'SEARCH_DB' | 'subtitles'>, videoId: string, language?: string, opts: { alsoWaiting?: boolean } = {}): Promise<boolean> {
	const row = await versionsDb(env)
		.prepare(`SELECT 1 AS found FROM caption_versions WHERE video_id = ?1 AND (?2 IS NULL OR language = ?2) AND (state = 'ready' ${opts.alsoWaiting ? "OR (state = 'in_progress' AND job_id IS NULL)" : ''}) LIMIT 1`)
		.bind(videoId, language ?? null)
		.first();
	if (row) return true;
	if (opts.alsoWaiting) {
		// Asked for with the release before versions: a file per language, and no version until its text is there
		const { objects } = await env.subtitles.list({ prefix: captionClaimsPrefix(videoId) });
		const legacy = objects.filter((o) => !o.key.slice(captionClaimsPrefix(videoId).length).startsWith('cv_') && (!language || o.key === `${captionClaimsPrefix(videoId)}${language}.json`));
		const states = await Promise.all(legacy.map(async (o) => (await (await env.subtitles.get(o.key))?.json()) as CaptionClaimState | undefined));
		if (states.some((s) => s?.status === 'queued' && Date.now() - Date.parse(s.requestedAt) < CLAIM_STALE_MS)) return true;
	}
	const drafts = await unadoptedDraftFiles(env.subtitles as never, videoId);
	return drafts.some((d) => !language || captionLanguageKey(d.language) === captionLanguageKey(language));
}
