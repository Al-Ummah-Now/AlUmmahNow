/**
 * The files the release before caption versions keeps captions in: a language's second track
 * (`<lang>.creator.vtt`, `<lang>.machine.vtt`), the file as it was uploaded (`original/<lang>.<format>`)
 * and its draft (`drafts/<lang>.json` with its saves). That release still runs while a rollout is under
 * way and may write any of them at any moment, and R2 has no conditional delete. So no request removes one:
 *
 * - `caption_old_files` says which write of a file (its mark) is kept in a version;
 * - an hour later, when no worker of that release is left, the job removes the file if it is still that
 *   very write. Anything written since becomes a version instead, and waits its own hour.
 *
 * After a rollback the other release writes again. The cron of this one then has a gap in its ticks, and
 * every file waits an hour from there. This release reads none of these files once the language has a version.
 */
import {
	CAPTION_UNPUBLISHED_FLAG,
	captionCuesFromVtt,
	captionDraftsPrefix,
	captionVersionFolder,
	captionVersionKey,
	renderCaptionVtt,
	subtitleTrackKey,
	type CaptionDraft,
	type SubtitleMetadata,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import { SubtitleService } from '../subtitles';
import { ensureVersions } from './versionAdopt';
import { DRAFT_ADOPTED, addFileVersion, listObjects, syncPublished, versionRows, versionsDb, type CaptionVersionsEnv } from './versions';

const HOUR_MS = 3600_000;
/** The cron ticks every 10 minutes. After a longer gap another release may have been at work. */
const TICK_GAP_MS = 15 * 60_000;

const iso = (ms: number) => new Date(ms).toISOString();
const sameLanguage = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** One write of a file: another one differs, also with the same text. */
export const fileMark = (object: { etag: string; uploaded?: Date }): string => `${object.etag}@${object.uploaded?.getTime() ?? 0}`;

/** Notes that this write of an old file is kept in a version (or, for a draft, went with its last one): it may go in an hour. */
export function keptOldFile(db: D1Database, videoId: string, language: string, key: string, mark: string, now = Date.now()): D1PreparedStatement {
	return db
		.prepare(
			`INSERT INTO caption_old_files (object_key, video_id, language, mark, due_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT (object_key) DO UPDATE SET mark = excluded.mark, due_at = excluded.due_at, seen_at = excluded.seen_at WHERE mark <> excluded.mark`,
		)
		.bind(key, videoId, language, mark, iso(now + HOUR_MS), iso(now));
}

interface OldFile {
	key: string;
	mark: string;
	etag: string;
	uploaded?: Date;
	/** A caption track; else the file as it was uploaded, in this format */
	format?: string;
	machine: boolean;
	/** Written by this release: its text is a version's */
	versioned: boolean;
}

/** A language's old files, however its code is spelled in their names. `except`: the file viewers get. */
async function oldFiles(bucket: R2Bucket, videoId: string, language: string, except: string): Promise<OldFile[]> {
	const [beside, originals] = await Promise.all([listObjects(bucket, { prefix: `${videoId}/`, delimiter: '/' }), listObjects(bucket, { prefix: `${videoId}/original/` })]);
	const found: OldFile[] = [];
	for (const o of beside) {
		const m = /^([^./]+)(?:\.(creator|machine))?\.vtt$/.exec(o.key.slice(videoId.length + 1));
		if (!m || !sameLanguage(m[1]!, language)) continue;
		const versioned = !!o.customMetadata?.versionId || o.customMetadata?.[CAPTION_UNPUBLISHED_FLAG] === '1';
		if (o.key === except && versioned) continue;
		found.push({ key: o.key, mark: fileMark(o), etag: o.etag, uploaded: o.uploaded, machine: (m[2] ?? o.customMetadata?.track) === 'machine', versioned });
	}
	for (const o of originals) {
		const m = /^([^./]+)\.(vtt|srt|sbv)$/.exec(o.key.slice(`${videoId}/original/`.length));
		if (m && sameLanguage(m[1]!, language)) found.push({ key: o.key, mark: fileMark(o), etag: o.etag, uploaded: o.uploaded, format: m[2]!, machine: false, versioned: false });
	}
	return found;
}

/** What is said and when, however it is written. */
const said = (vtt: string) => JSON.stringify(captionCuesFromVtt(vtt).map(({ startMs, endMs, segments }) => [startMs, endMs, segments]));
const NOTHING = '[]';

async function asVtt(text: string, language: string): Promise<string | null> {
	try {
		return (await new SubtitleService().processSubtitle(text, language, '')).webvttContent;
	} catch {
		return null;
	}
}

/** Everything the language's versions hold: what is said in each of their texts, and the uploaded files. */
async function keptTexts(env: CaptionVersionsEnv, videoId: string, language: string): Promise<{ said: Set<string>; originals: Set<string> }> {
	const kept = { said: new Set<string>(), originals: new Set<string>() };
	for (const row of await versionRows(env, videoId, language)) {
		const folder = captionVersionFolder(videoId, row.language, row.id);
		for (const key of [captionVersionKey(videoId, row.language, row.id), ...(await listObjects(env.subtitles, { prefix: folder })).map((o) => o.key)]) {
			const text = await (await env.subtitles.get(key))?.text();
			if (!text) continue;
			if (key.startsWith(`${folder}original.`)) kept.originals.add(text);
			else kept.said.add(said(key.endsWith('.json') ? renderCaptionVtt(JSON.parse(text) as CaptionDraft) : text));
		}
	}
	return kept;
}

/**
 * Makes sure every old file of the language is in a version, and notes it. A file that is in none (an
 * upload the other release is storing right now, or one that stopped half way) becomes one. Removes nothing.
 */
export async function keepOldFiles(env: CaptionVersionsEnv, videoId: string, language: string, served: string): Promise<void> {
	const db = versionsDb(env);
	const files = await oldFiles(env.subtitles, videoId, language, served);
	if (!files.length) return;
	const { results } = await db.prepare('SELECT object_key, mark FROM caption_old_files WHERE video_id = ?').bind(videoId).all<{ object_key: string; mark: string }>();
	const marks = new Map(results.map((r) => [r.object_key, r.mark]));
	const fresh = files.filter((f) => marks.get(f.key) !== f.mark);
	if (!fresh.length) return;

	const kept = await keptTexts(env, videoId, language);
	const notes: D1PreparedStatement[] = [];
	const read: Array<OldFile & { text: string; vtt: string | null }> = [];
	for (const file of fresh) {
		if (file.versioned) {
			// What viewers had under another spelling of the language: emptied now, so no reader finds the old text there
			const emptied = await env.subtitles.put(file.key, 'WEBVTT\n', { httpMetadata: { contentType: 'text/vtt' }, customMetadata: { [CAPTION_UNPUBLISHED_FLAG]: '1' }, onlyIf: { etagMatches: file.etag } });
			if (emptied) notes.push(keptOldFile(db, videoId, language, file.key, fileMark(emptied)));
			continue;
		}
		const object = await env.subtitles.get(file.key);
		if (!object) continue;
		const text = await object.text();
		// As it is now: what is noted is what was read
		read.push({ ...file, mark: fileMark(object), text, vtt: file.format ? await asVtt(text, language) : text });
	}
	// The tracks first, each with the file it was made from
	for (const file of [...read.filter((f) => !f.format), ...read.filter((f) => f.format)]) {
		const words = file.vtt === null ? NOTHING : said(file.vtt);
		if (words !== NOTHING && !(file.format ? kept.originals.has(file.text) : kept.said.has(words))) {
			const from = file.format ? file : file.machine ? undefined : read.find((f) => f.format && f.vtt !== null && said(f.vtt) === words);
			const original = from?.text ?? file.text;
			await addFileVersion(
				env,
				{ videoId, language, kind: file.machine ? 'transcribe' : 'upload', vtt: file.vtt!, original, format: from?.format ?? 'vtt', userId: null, requestKey: `old|${file.key}|${file.mark}` },
				file.uploaded,
			);
			kept.said.add(words);
			kept.originals.add(original);
		}
		notes.push(keptOldFile(db, videoId, language, file.key, file.mark));
	}
	if (notes.length) await db.batch(notes);
}

/** An old file whose hour may be over. */
export interface OldFileRow {
	object_key: string;
	video_id: string;
	language: string;
	mark: string;
}

/** Cron: files that wait saw another tick of this release; after a gap they wait an hour more. */
export async function tickOldFiles(db: D1Database, now: number): Promise<void> {
	await db.batch([
		db.prepare('UPDATE caption_old_files SET due_at = MAX(due_at, ?) WHERE seen_at < ?').bind(iso(now + HOUR_MS), iso(now - TICK_GAP_MS)),
		db.prepare('UPDATE caption_old_files SET seen_at = ?').bind(iso(now)),
	]);
}

/** The condition on `caption_old_files` for what may be removed now, with its two values. */
export const OLD_FILE_DUE = 'due_at <= ? AND seen_at >= ?';
export const oldFileDue = (now: number): [string, string] => [iso(now), iso(now - TICK_GAP_MS)];

/** Removes one old file if it is still the write a version keeps; else what was written since is kept, and waits its own hour. */
export async function removeOldFile(env: CaptionVersionsEnv, row: OldFileRow): Promise<void> {
	const { object_key: key, video_id: videoId, language } = row;
	const db = versionsDb(env);
	const done = () => db.prepare('DELETE FROM caption_old_files WHERE object_key = ? AND mark = ?').bind(key, row.mark).run();
	if (key.startsWith(captionDraftsPrefix(videoId))) {
		// A draft written since has no `adopted` mark: it is a version of its own by now
		await ensureVersions(env, videoId);
		const held = await env.subtitles.head(key);
		const same = held ? fileMark(held) === row.mark : true;
		if (same && !(await versionRows(env, videoId, language)).some((r) => r.legacy_ref !== null)) {
			const saves = await listObjects(env.subtitles, { prefix: `${key.slice(0, -'.json'.length)}/` });
			await env.subtitles.delete([key, ...saves.map((o) => o.key)]);
		}
		await done();
		return;
	}

	const held = await env.subtitles.head(key);
	if (held && fileMark(held) !== row.mark) {
		// A version's own text has taken its place, or the other release wrote it again
		if (!held.customMetadata?.versionId && held.customMetadata?.[CAPTION_UNPUBLISHED_FLAG] !== '1') {
			logger.info('[CaptionVersions] An old caption file was written again; it becomes a version', { videoId, key });
			await ensureVersions(env, videoId);
			await keepOldFiles(env, videoId, language, await servedKey(env, videoId, language));
		}
		await done();
		return;
	}
	// The file viewers get is never removed: one the other release wrote there is written over
	if (held && key === (await servedKey(env, videoId, language))) await syncPublished(env, videoId, language, { repair: true });
	else if (held) await env.subtitles.delete(key);
	await done();
}

async function servedKey(env: CaptionVersionsEnv, videoId: string, language: string): Promise<string> {
	const metadata = (await (await env.subtitles.get(`${videoId}/metadata.json`))?.json()) as SubtitleMetadata | undefined;
	return subtitleTrackKey(videoId, metadata?.tracks.find((t) => sameLanguage(t.language, language)) ?? { language });
}

/** The draft of a language whose last version from it is deleted: it goes too, unless it was written again (it is not `adopted` then). */
export async function draftToRemove(env: Pick<CaptionVersionsEnv, 'SEARCH_DB' | 'subtitles'>, videoId: string, key: string, language: string): Promise<D1PreparedStatement[]> {
	const held = await env.subtitles.head(key);
	if (held && held.customMetadata?.[DRAFT_ADOPTED] !== '1') return [];
	return [keptOldFile(versionsDb(env), videoId, language, key, held ? fileMark(held) : 'none')];
}
