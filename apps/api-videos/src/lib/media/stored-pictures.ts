/**
 * The job images.write-anew: pictures that were stored before uploads were written anew (clean-picture.ts) are written
 * anew where they are, at the same address. It walks the storage itself, so that a picture no record names has its turn
 * too: the images of this environment (imageFiles.ts ownImagePath), the covers on R2, the clear files and copies of
 * uploaded pictures (picture-files.ts) and the pictures of brand kits.
 *
 * Three phases take turns, and the place reached is kept in the job's params:
 *   find     read on from there, and note which pictures have to be written
 *   write    write those, and empty the caches of all of them: also after a try that was cut off half way
 *   confirm  a file that was deleted while it was written is deleted again
 * A picture that is as it should be is not written, so every step may run twice. What can't be read as a picture stays as
 * it is; at the end the job fails with a number and examples, and Retry begins again.
 */
import type { AdminJob } from '@al-ummah/shared-types';
import { createJob, flagAdminJobFailed, type JobEnv, type JobOutcome } from '../admin/jobs';
import { pictureNamedByCase, underTakedown } from '../privacy/erase-targets';
import { videoOfPicture } from './blur-corrections';
import { cleanPicture, pictureType } from './clean-picture';
import { deleteImageFile, listStoredFiles, listStoredFolders, purgeBunnyEdge, putPicture } from './imageFiles';
import { readPictures } from './picture-blur';
import { MAX_PICTURE_BYTES, publicUrl, type PictureCheckEnv } from './picture-check';
import { deletePictureFile, publicFile } from './picture-files';
import { purgeCdnOrThrow } from './r2-delivery';

type Place = 'zone' | 'MEDIA' | 'MEDIA_PRIVATE';
/** `path`: in the image storage, or a key in the bucket. `video`, `owned`: what showed, before it was written, that the file was there to stay */
interface Found {
	place: Place;
	path: string;
	video?: string;
	owned?: boolean;
}
interface At {
	area: number;
	/** The folder being read, in an area of the image storage that has one for each video or channel */
	folder?: string;
	/** The last file that was read: the next one comes after it */
	file?: string;
}
interface Params {
	phase?: 'find' | 'write' | 'confirm' | 'end';
	at?: At;
	todo?: Found[];
	checked?: number;
	written?: number;
	left?: number;
	examples?: string[];
	edge?: 'not_configured';
}

const AREAS: readonly ({ zone: string; folders: boolean } | { bucket: 'MEDIA' | 'MEDIA_PRIVATE'; prefix: string; only?: RegExp })[] = [
	// Avatars, banners and imported covers lie at the root
	{ zone: '/', folders: false },
	{ zone: '/thumbnails/', folders: true },
	{ zone: '/community-posts/', folders: true },
	{ zone: '/channel-design/', folders: true },
	{ bucket: 'MEDIA', prefix: 'pub/thumbs/' },
	{ bucket: 'MEDIA', prefix: 'pub/pictures/' },
	{ bucket: 'MEDIA_PRIVATE', prefix: 'priv/pictures/' },
	// Video and audio are kept there too
	{ bucket: 'MEDIA_PRIVATE', prefix: 'studio/', only: /^studio\/[^/]+\/assets\/[^/]+$/ },
];

/** One step reads so many files or folders, or so much, and writes so many: the caches take 30 addresses in one call */
const READS = 60;
const READ_BYTES = 60 * 1024 * 1024;
const WRITES = 30;
const LIST = 200;
const EXAMPLES = 5;
/** Between a write and the look whether the file was deleted meanwhile */
const CONFIRM_SECONDS = 30;
const WAIT_SECONDS = 120;
/** While one of these takes stored images away nothing is written: the image storage has no conditional write */
const DELETING = ['channel.purge', 'video.purge', 'user.delete-data', 'user.erase-media', 'user.erase-run', 'csam.contain', 'retention.purge-deleted', 'live.purge-streams'];

/** Sorts behind every name */
const BEHIND_ALL = '\uffff';

type Listed = { at: At; file?: { place: Place; path: string; size?: number } };
const after = (name: string, last: string | undefined) => last === undefined || name > last;
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Every stored file from a place on, and each folder and area once it was read: `at` goes on behind it. */
async function* storedFrom(env: PictureCheckEnv, from: At): AsyncGenerator<Listed> {
	for (let area = from.area; area < AREAS.length; area++) {
		const one = AREAS[area]!;
		const start: At = area === from.area ? from : { area };
		if ('zone' in one) {
			const folders = one.folders ? (await listStoredFolders(env as never, one.zone)).sort(byName).filter((name) => start.folder === undefined || name >= start.folder) : [undefined];
			for (const folder of folders) {
				const last = folder === start.folder ? start.file : undefined;
				const files = await listStoredFiles(env as never, folder === undefined ? one.zone : `${one.zone}${folder}/`);
				for (const { path, size } of files.sort((a, b) => byName(a.path, b.path))) {
					if (after(path, last)) yield { at: { area, folder, file: path }, file: { place: 'zone', path, size } };
				}
				yield { at: { area, folder, file: BEHIND_ALL } };
			}
		} else {
			const bucket = env[one.bucket];
			let last = start.file;
			while (bucket) {
				const page = await bucket.list({ prefix: one.prefix, limit: LIST, ...(last ? { startAfter: last } : {}) });
				for (const { key, size } of page.objects) yield { at: { area, file: key }, ...(!one.only || one.only.test(key) ? { file: { place: one.bucket, path: key, size } } : {}) };
				last = page.objects.at(-1)?.key;
				if (!page.truncated || !last) break;
			}
		}
		yield { at: { area: area + 1 } };
	}
}

interface Stored {
	bytes: Uint8Array;
	put(picture: NonNullable<ReturnType<typeof cleanPicture>>): Promise<boolean>;
}

/** The file as it is stored. Null: gone, or not a picture among a brand kit's files. */
async function readStored(env: PictureCheckEnv, { place, path }: Found): Promise<Stored | null> {
	if (place === 'zone') {
		const file = await publicFile(env, path);
		if (!file) return null;
		return {
			bytes: new Uint8Array(await file.bytes()),
			put: async (picture) => {
				if (!(await putPicture(env as never, path, picture))) throw new Error('The image storage refused a picture');
				return true;
			},
		};
	}
	const bucket = env[place]!;
	if (path.startsWith('studio/')) {
		const start = await bucket.get(path, { range: { offset: 0, length: 16 } });
		if (!start || !pictureType(new Uint8Array(await start.arrayBuffer()))) return null;
	}
	const object = await bucket.get(path);
	if (!object) return null;
	return {
		bytes: new Uint8Array(await object.arrayBuffer()),
		// Not when it was deleted or replaced since
		put: async (picture) => !!(await bucket.put(path, picture.bytes, { onlyIf: { etagMatches: object.etag }, httpMetadata: object.httpMetadata, customMetadata: object.customMetadata })),
	};
}

/** What records call the picture. Null: a file of an uploaded picture that no row has. */
async function pathOf(env: PictureCheckEnv, { place, path }: Found): Promise<string | null> {
	if (place === 'zone') return path;
	if (path.startsWith('pub/thumbs/')) return `/${path}`;
	const rev = /^(?:pub|priv)\/pictures\/([^/]+)\//.exec(path)?.[1];
	if (!rev) return null;
	const row = await env.SEARCH_DB!.prepare('SELECT path FROM picture_blur WHERE clear_rev = ?1 OR shown_rev IN (?1) UNION SELECT path FROM picture_blur WHERE clear_rev = (SELECT clear_rev FROM picture_copies WHERE rev = ?1) LIMIT 1').bind(rev).first<{ path: string }>();
	return row?.path ?? null;
}

/**
 * An open case wants its pictures as they were, and one whose public file is about to go is not written again. Whose a file
 * is must be known for that: one that can't be told stays as it is.
 */
async function mayWrite(env: PictureCheckEnv, found: Found): Promise<boolean> {
	const db = env.SEARCH_DB!;
	const owner = /^studio\/([^/]+)\//.exec(found.path)?.[1];
	// The folder's name is the account's id, with these two characters replaced (lib/studio/brandKit.ts)
	if (found.place === 'MEDIA_PRIVATE' && owner) {
		return !(await db.prepare(`SELECT 1 AS x FROM (SELECT target_id AS id FROM admin_jobs WHERE kind = 'csam.contain' AND target_kind = 'user' UNION SELECT target_id FROM media_erase_targets WHERE target_kind = 'user') o
			WHERE replace(replace(o.id, '|', '_'), ':', '_') = ? AND ${underTakedown("'user'", 'o.id')} LIMIT 1`).bind(owner).first());
	}
	const path = await pathOf(env, found);
	if (!path) return false;
	const held = await db.prepare(
		`SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM image_owners i WHERE i.path = ?1 AND (${underTakedown("'user'", 'i.owner_id')} OR ${underTakedown("'channel'", 'i.channel_id')}))
			OR ${pictureNamedByCase('?1')} OR ${underTakedown("'video'", '?2')}`,
	).bind(path, videoOfPicture(path) ?? '').first();
	if (held) return false;
	return found.place !== 'zone' || (await readPictures(env, [path])).get(path)?.clear !== 'private';
}

const ownerRow = async (env: PictureCheckEnv, path: string) => !!(await env.SEARCH_DB!.prepare('SELECT 1 AS x FROM image_owners WHERE path = ?').bind(path).first());
const videoThere = async (env: PictureCheckEnv, id: string) => !!(await env.videos?.head(id));

/** What shows that the file is there to stay. A cover goes with its video, whoever uploaded it; any other image with its row. */
async function proofOf(env: PictureCheckEnv, { place, path }: Found): Promise<Pick<Found, 'video' | 'owned'>> {
	if (place !== 'zone') return {};
	const video = videoOfPicture(path);
	if (video) return (await videoThere(env, video)) ? { video } : {};
	return (await ownerRow(env, path)) ? { owned: true } : {};
}

/** Every cache of these addresses, sizes too (the same address with a query). Private files have none. */
async function emptyCaches(env: PictureCheckEnv, files: readonly Found[]): Promise<boolean> {
	const zone = files.filter(({ place }) => place === 'zone').map(({ path }) => publicUrl(env, path));
	const urls = [...zone, ...files.filter(({ place }) => place === 'MEDIA').map(({ path }) => publicUrl(env, `/${path}`))];
	if (!urls.length) return true;
	const edge = zone.length ? await purgeBunnyEdge(env, zone.flatMap((url) => [url, `${url}*`])) : 'purged';
	if (edge === 'failed') throw new Error("Bunny's cache was not emptied");
	const cdn = await purgeCdnOrThrow(env as never, { prefixes: urls.map((url) => url.replace(/^https:\/\//, '')) });
	return edge === 'purged' && cdn === 'purged';
}

const resultOf = ({ checked = 0, written = 0, left = 0, edge }: Params) => ({ checked, written, left, ...(edge ? { caches: edge } : {}) });
const goOn = (params: Params, delaySeconds?: number): JobOutcome => ({ done: false, params: { ...params }, result: resultOf(params), ...(delaySeconds ? { delaySeconds } : {}) });

async function find(env: PictureCheckEnv, params: Params): Promise<Params> {
	let { checked = 0, left = 0, at = { area: 0 } } = params;
	const examples = [...(params.examples ?? [])];
	const todo: Found[] = [];
	let reads = 0;
	let bytes = 0;
	for await (const { at: next, file } of storedFrom(env, at)) {
		if (file) {
			const big = (file.size ?? 0) > MAX_PICTURE_BYTES;
			// A brand kit's videos are large, and not read
			const stored = big && file.path.startsWith('studio/') ? null : big ? undefined : await readStored(env, file);
			if (stored !== null) {
				checked++;
				bytes += stored?.bytes.length ?? 0;
				const picture = stored && cleanPicture(stored.bytes);
				if (!picture) {
					left++;
					if (examples.length < EXAMPLES) examples.push(file.path);
				} else if (picture.changed) {
					const found = { place: file.place, path: file.path };
					if (await mayWrite(env, found)) todo.push({ ...found, ...(await proofOf(env, found)) });
					else left++;
				}
			}
		}
		at = next;
		if (++reads >= READS || bytes >= READ_BYTES || todo.length >= WRITES) break;
	}
	return { ...params, phase: todo.length ? 'write' : 'find', at, todo, checked, left, examples };
}

async function write(env: PictureCheckEnv, params: Params): Promise<Params> {
	const todo = params.todo ?? [];
	let written = params.written ?? 0;
	for (const found of todo) {
		// A case may have been opened since it was read
		if (!(await mayWrite(env, found))) continue;
		const stored = await readStored(env, found);
		const picture = stored && cleanPicture(stored.bytes);
		if (picture?.changed && (await stored!.put(picture))) written++;
	}
	const emptied = await emptyCaches(env, todo);
	return { ...params, phase: 'confirm', written, ...(emptied ? {} : { edge: 'not_configured' as const }) };
}

/** A deletion that came between the read and the write of a file left it there again. */
async function confirm(env: PictureCheckEnv, params: Params): Promise<Params> {
	const again: Found[] = [];
	for (const found of params.todo ?? []) {
		if (found.place !== 'zone') continue;
		const row = (await readPictures(env, [found.path])).get(found.path);
		if ((found.owned && !(await ownerRow(env, found.path))) || (found.video && !(await videoThere(env, found.video)))) await deleteImageFile(env as never, found.path);
		else if (row?.clear !== 'private' || !(await deletePictureFile(env as never, row, 'public'))) continue;
		again.push(found);
	}
	await emptyCaches(env, again);
	return { ...params, phase: 'find', todo: [] };
}

const deletingNow = async (env: PictureCheckEnv) =>
	!!(await env.SEARCH_DB!.prepare("SELECT 1 AS x FROM admin_jobs WHERE status = 'running' AND kind IN (SELECT value FROM json_each(?)) LIMIT 1").bind(JSON.stringify(DELETING)).first());

/** One step of the job. */
export async function runStoredPicturesStep(rawEnv: unknown, job: Pick<AdminJob, 'params' | 'lastError'>): Promise<JobOutcome> {
	const env = rawEnv as PictureCheckEnv;
	if (!env.SEARCH_DB) throw new Error('SEARCH_DB is not bound');
	let params = job.params as Params;
	// Retry takes the error away, and then it begins again; the queue's own next try does not
	if (params.phase === 'end') {
		if (job.lastError) return ended(params);
		params = {};
	}
	if (params.phase === 'write') {
		if (await deletingNow(env)) return { later: WAIT_SECONDS };
		return goOn(await write(env, params), CONFIRM_SECONDS);
	}
	const next = await find(env, params.phase === 'confirm' ? await confirm(env, params) : params);
	if (next.todo?.length || next.at!.area < AREAS.length) return goOn(next);
	await env.SEARCH_DB.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES (?, 'done', ?) ON CONFLICT(key) DO NOTHING").bind(DONE, Date.now()).run();
	return next.left ? ended({ ...next, phase: 'end' }) : { done: true, result: resultOf(next) };
}

function ended(params: Params): JobOutcome {
	const examples = params.examples?.length ? ` These can't be read as pictures, for example: ${params.examples.join(', ')}` : '';
	return { retryError: `${params.left} stored pictures were left as they are.${examples}`, params: { ...params }, result: resultOf(params) };
}

/** The run's id: one row, so two starters make one job. A later need for a full run takes a new number. */
export const STORED_PICTURES_JOB_ID = 'images-write-anew-1';
/** search_meta: that run reached its end. Kept for good, while finished jobs are purged after their retention. */
const DONE = `images:write-anew:${STORED_PICTURES_JOB_ID}`;

/** Cron: queues the run if there never was one. From then on the job's own path has it. Returns the job it started. */
export async function startStoredPicturesOnce(env: JobEnv): Promise<AdminJob | null> {
	if (!env.SEARCH_DB || !env.ADMIN_JOBS_QUEUE) return null;
	const known = await env.SEARCH_DB
		.prepare('SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM search_meta WHERE key = ?) OR EXISTS (SELECT 1 FROM admin_jobs WHERE id = ?)')
		.bind(DONE, STORED_PICTURES_JOB_ID)
		.first();
	if (known) return null;
	const job = await createJob(env, { id: STORED_PICTURES_JOB_ID, kind: 'images.write-anew', targetKind: 'user', targetId: 'stored-images', actorId: 'system' });
	// The queue refused it: failed already, with nobody to say so
	if (job.status === 'failed') flagAdminJobFailed(env, job, job.lastError ?? 'Could not queue the job');
	return job;
}
