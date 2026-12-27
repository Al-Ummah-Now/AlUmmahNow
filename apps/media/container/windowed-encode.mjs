// Encodes a long source in windows (windows.mjs), saving each finished one, and joins them into the same
// output folder the one pass writes. A later attempt takes the saved windows and encodes the rest.
//
// Saved under this job's own prefix in the private bucket (work.internal, transcode-work/<video>/<job>/),
// which nothing serves and the Worker deletes when the job ends:
//   source.json                    the original's hash and facts, so it is not read through again
//   w<n>-<rung>.mp4, audio.mp4     encoded files (w<n>-<rung>-<take>.mp4 of a split encode: split-encode.mjs), then
//   one-pass.json                  the windows of this source could not be joined: the next attempt does not try
//   w<n>.json, audio.json          what they are: a file without its .json was not finished and is ignored
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errorReason } from './errors.mjs';
import { AUDIO_RENDITION, ffmpegArgs, masterVariants, progressSeconds, publishedMaster, STREAM_FILE, wholeAudioArgs } from './ladder.mjs';
import { encodeSplit } from './split-encode.mjs';
import { mediaPlaylist, parseMediaPlaylist, renditionBitrates } from './prebuilt.mjs';
import { appendFragments, encodeWindows, fragmentTimes, sampleDescription, seekCheckArgs, seeksExactly, timescale, windowStart } from './windows.mjs';

/** The attempt stopped because the platform is replacing the container: the next one goes on from what is saved. */
export const drained = () => Object.assign(new Error('container_restarted'), { drained: true, stopReason: 'stopped after saving its work: the platform is replacing the container' });

/** The windows cannot be joined as the one pass would be. */
export const unjoinable = (why) => new Error(`windows: ${why}`);

/** The disk is full, as Node or FFmpeg says it. */
export const diskFull = (error) => error?.code === 'ENOSPC' || !!error?.stderrTail?.some((line) => /No space left on device/i.test(line));

/**
 * Whether a failed windowed encode goes on as one pass at once. Every fault of cutting, checking and joining
 * does, foreseen or not: it would come back the same on each attempt, and the one pass does not need any of
 * that. The rest is no fault of the windows and means what it always did: a stop, a source that cannot be
 * read, a full disk, storage that does not take the output (`storage`: the next attempt goes on from the saved
 * windows), a job that is refused, and a run of FFmpeg that failed (tried again; the job's last attempt is one
 * pass, jobs.ts lastAttempt).
 */
export const onePassInstead = (error) => !(error?.fatal || error?.drained || error?.sourceRead || error?.storage || diskFull(error) || (error && Object.hasOwn(error, 'exitCode')));

/**
 * What a saved file was encoded from and with (`source`: the original's hash; `encoder`: FFmpeg's version).
 * After a change of any of it the saved files are not used, and the source is encoded again.
 */
export function encodeKey({ rungs, info, windows, source, encoder }) {
	const args = [...windows.map((window) => ffmpegArgs({ input: 'src', out: 'out', rungs, hasAudio: info.hasAudio && window.index === 0, fps: info.fps, plan: info.plan, cube: info.cube ? 'cube' : undefined, window })), wholeAudioArgs({ input: 'src', out: 'out' })];
	return createHash('sha256').update(JSON.stringify([source, encoder, args])).digest('hex').slice(0, 32);
}

/** One rendition being joined: the first window's init, then every window's fragments. */
class Joined {
	/**
	 * @param {string} dir where its playlist goes, and its file when it has no upload
	 * @param {import('./multipart.mjs').RollingUpload} [upload] takes the file instead of the disk
	 */
	constructor(dir, upload) {
		this.dir = dir;
		this.upload = upload;
		this.target = null;
	}

	async start(init) {
		await mkdir(this.dir, { recursive: true });
		this.file = this.upload ? null : await open(join(this.dir, STREAM_FILE), 'w');
		const sink = this.upload ?? this.file;
		await sink.write(init);
		this.init = init;
		this.target = { sink, bytes: init.length, segments: [] };
	}

	add(file, playlist, shift) {
		return appendFragments(this.target, file, playlist, shift, STREAM_FILE);
	}

	/** Ends the file and writes its playlist; the rendition's measured bitrates. */
	async finish() {
		await this.upload?.finish();
		await this.close();
		const playlist = { init: STREAM_FILE, initRange: { offset: 0, length: this.init.length }, segments: this.target.segments };
		await writeFile(join(this.dir, 'index.m3u8'), mediaPlaylist(playlist));
		return renditionBitrates(playlist, { [STREAM_FILE]: this.target.bytes });
	}

	/** Whatever happened: no open file, and no open upload when finish() did not end it. */
	async close() {
		await this.file?.close().catch(() => undefined);
		await this.upload?.abort();
	}
}

export const readRange = async (file, { offset, length }) => {
	const handle = await open(file, 'r');
	try {
		const buf = Buffer.alloc(length);
		await handle.read(buf, 0, length, offset);
		return buf;
	} finally {
		await handle.close();
	}
};

/** The playlist FFmpeg wrote for a single-file rendition, or null when it wrote none (no frames). */
async function ownPlaylist(dir) {
	const text = await readFile(join(dir, 'index.m3u8'), 'utf8').catch(() => '');
	if (!text.includes('#EXTINF:')) return null;
	const playlist = parseMediaPlaylist(text, { byteRange: true });
	if (!playlist.ok || !playlist.initRange) throw new Error(`window playlist: ${playlist.ok ? 'no byte ranges' : playlist.reason}`);
	return playlist;
}

/** A stored playlist is what ownPlaylist returned; anything else is not used. */
export const soundPlaylist = (p) => p?.initRange?.length > 0 && Array.isArray(p.segments) && p.segments.length > 0 && p.segments.every((s) => s.seconds > 0 && s.range?.length > 0 && s.range.offset >= 0);

/**
 * The windows of this source when it can be encoded so, else null (one pass). FFmpeg must land on a
 * keyframe at or before every window's start.
 */
export async function windowsFor(input, info, { run, log, limits }) {
	try {
		const windows = encodeWindows(info, limits);
		if (!windows) return null;
		if (seeksExactly(await run('ffprobe', seekCheckArgs(input, windows, info.startTime)), windows, info.startTime)) return windows;
		log('one pass: the source does not seek exactly');
	} catch (error) {
		log('one pass: seek check failed', { error: errorReason(error) });
	}
	return null;
}

/** The names a window's files are saved under. `take`: of a split encode, where two containers may encode the same window */
export const windowNames = (index, rungs, take) => Object.fromEntries(rungs.map((r) => [r.name, `w${index}-${r.name}${take ? `-${take}` : ''}.mp4`]));

const windowPaths = (at, rungs) => Object.fromEntries(rungs.map((r) => [r.name, join(at, r.name, STREAM_FILE)]));
const windowFolders = async (at, folders) => { for (const folder of folders) await mkdir(join(at, folder), { recursive: true }); };

/** A finished window as it was saved under `key`: `{ at, files, facts }` in the folder `at`, or null when there is none. */
export async function savedWindow({ work, key, at, rungs, index }) {
	const facts = await work.json(`w${index}.json`);
	if (facts?.key !== key || !rungs.every((r) => soundPlaylist(facts.playlists?.[r.name]))) return null;
	const files = windowPaths(at, rungs);
	const names = windowNames(index, rungs, facts.take);
	await windowFolders(at, rungs.map((r) => r.name));
	const fetched = await Promise.all(rungs.map((r) => work.fetch(names[r.name], files[r.name])));
	return fetched.every(Boolean) ? { at, files, facts } : null;
}

/**
 * Encodes one window into the folder `at`: its files and what a joiner needs to know of them.
 * @param {{ input: string, at: string, rungs: any[], info: any, window: import('./windows.mjs').EncodeWindow, run: Function, checkInput: () => void, onSeconds: (seconds: number) => void, signal?: AbortSignal }} o
 */
export async function encodeWindow({ input, at, rungs, info, window, run, checkInput, onSeconds, signal }) {
	const sounds = info.hasAudio && window.index === 0;
	await windowFolders(at, [...rungs.map((r) => r.name), ...(sounds ? [AUDIO_RENDITION] : [])]);
	await run('ffmpeg', ffmpegArgs({ input, out: at, rungs, hasAudio: sounds, fps: info.fps, plan: info.plan, cube: info.cube, window }), (line) => {
		const s = progressSeconds(line);
		if (s !== null) onSeconds(s);
	}, undefined, signal);
	// A source that could not be read looks to FFmpeg like one that ended
	checkInput();
	const playlists = {};
	for (const r of rungs) {
		playlists[r.name] = await ownPlaylist(join(at, r.name));
		if (!playlists[r.name]) throw unjoinable(`no picture in ${window.index}`);
	}
	const facts = { playlists };
	if (window.index === 0) {
		facts.master = await readFile(join(at, 'master.m3u8'), 'utf8');
		if (info.hasAudio) {
			const sound = await ownPlaylist(join(at, AUDIO_RENDITION));
			if (!sound) throw unjoinable('no sound in the first');
			const file = join(at, AUDIO_RENDITION, STREAM_FILE);
			// How the one pass lines the sound up with the picture: its init and its first fragment's time
			facts.sound = { init: (await readRange(file, sound.initRange)).toString('base64'), times: fragmentTimes(await readRange(file, sound.segments[0].range)) };
		}
	}
	return { at, files: windowPaths(at, rungs), facts };
}

/**
 * Adds a window to the renditions being joined; the frames it has.
 * @param {Record<string, Joined>} joined
 */
async function joinWindow(joined, rungs, window, part) {
	let frames = 0;
	for (const r of rungs) {
		const playlist = part.facts.playlists[r.name];
		const init = await readRange(part.files[r.name], playlist.initRange);
		const rendition = joined[r.name];
		if (window.index === 0) await rendition.start(init);
		else if (!sampleDescription(init).equals(sampleDescription(rendition.init)) || timescale(init) !== timescale(rendition.init)) throw unjoinable(`${window.index} has other codec settings (${r.name})`);
		const ticks = (window.startFrame * timescale(init) * window.rate.den) / window.rate.num;
		await rendition.add(part.files[r.name], playlist, { tfdt: Math.round(ticks), sidx: Math.round(ticks) });
		frames = windowFrames(playlist, window);
	}
	// The picture ends minutes before the container says (only the last window has no count): the one pass
	// decides what such a file shows, so that a short window can never cut a video off
	if (window.frames !== null && frames !== window.frames) throw unjoinable(`${window.index} has ${frames} of ${window.frames} frames`);
	return frames;
}

/** The frames a window's playlist says it has. */
export const windowFrames = (playlist, window) => Math.round((playlist.segments.reduce((n, s) => n + s.seconds, 0) * window.rate.num) / window.rate.den);

/**
 * With `split` the windows are encoded here and by helpers at once (split-encode.mjs); without it one after the
 * other here.
 * @param {{
 *   input: string, out: string, dir: string, rungs: any[], info: any, key: string,
 *   windows: import('./windows.mjs').EncodeWindow[],
 *   work: { json(name: string): Promise<any>, fetch(name: string, dest: string): Promise<boolean>, save(name: string, file: string): Promise<void>, saveJson(name: string, value: unknown): Promise<void> },
 *   run: (cmd: string, args: string[], onLine?: (line: string) => void, timeoutMs?: number, signal?: AbortSignal) => Promise<string>,
 *   log: (msg: string, extra?: object) => void,
 *   checkInput: () => void,
 *   stopping: () => boolean,
 *   onProgress: (seconds: number, savedWindows: number) => void,
 *   uploadOf?: (rendition: string) => import('./multipart.mjs').RollingUpload,
 *   split?: import('./split-encode.mjs').SplitTable,
 *   everySaved?: boolean,
 * }} o `everySaved`: windows after one that is not saved may be (helpers saved them)
 * `uploadOf`: the renditions are uploaded as they are joined and are never on disk (disk.mjs)
 */
export async function encodeInWindows(o) {
	const { input, out, dir, rungs, info, windows, key, work, run, log } = o;
	const ended = new globalThis.AbortController();
	const joined = Object.fromEntries(rungs.map((r) => [r.name, new Joined(join(out, r.name), o.uploadOf?.(r.name))]));
	// Only a source with sound has this rendition, and its upload
	const audio = info.hasAudio ? new Joined(join(out, AUDIO_RENDITION), o.uploadOf?.(AUDIO_RENDITION)) : null;
	let saved = 0;
	let first = null;

	/** Saving is what makes a stop cheap, never what makes a job fail. */
	const save = async (what, files, facts) => {
		try {
			await Promise.all(files.map(([name, file]) => work.save(name, file)));
			await work.saveJson(`${what}.json`, { ...facts, key });
			return true;
		} catch (error) {
			log('could not save finished work', { what, error: errorReason(error) });
			return false;
		}
	};
	const savedFacts = async (what) => {
		const facts = await work.json(`${what}.json`);
		return facts?.key === key ? facts : null;
	};

	// The sound of the whole source beside the windows. It must not end the process while a window runs
	const wholeAudio = info.hasAudio ? (async () => {
		const audioDir = join(dir, 'audio');
		const file = join(audioDir, AUDIO_RENDITION, STREAM_FILE);
		await mkdir(join(audioDir, AUDIO_RENDITION), { recursive: true });
		const facts = await savedFacts('audio');
		if (soundPlaylist(facts?.playlist) && await work.fetch('audio.mp4', file)) return { file, playlist: facts.playlist };
		await run('ffmpeg', wholeAudioArgs({ input, out: audioDir }), () => undefined, undefined, ended.signal);
		o.checkInput();
		const playlist = await ownPlaylist(join(audioDir, AUDIO_RENDITION));
		if (!playlist) throw unjoinable('no sound');
		await save('audio', [['audio.mp4', file]], { playlist });
		return { file, playlist };
	})() : null;
	const audioDone = wholeAudio?.then((value) => ({ value }), (error) => ({ error }));

	/** A window's files and facts, from an earlier attempt or encoded now. */
	const windowFiles = async (window, resuming) => {
		const at = join(dir, `w${window.index}`);
		const part = resuming ? await savedWindow({ work, key, at, rungs, index: window.index }) : null;
		if (part) return { ...part, resumed: true };
		// Between windows, never in one: what is being encoded is finished and saved
		if (o.stopping()) return stopSaved();
		return { ...await encodeWindow({ input, at, rungs, info, window, run, checkInput: o.checkInput, onSeconds: (s) => o.onProgress(windowStart(window) + s, saved) }), resumed: false };
	};

	let saving = Promise.resolve();
	/** What the next attempt needs is saved, the sound too (the caller's drain limit ends a long wait). */
	const stopSaved = async () => {
		await saving;
		await audioDone;
		throw drained();
	};
	const oneByOne = async () => {
		let resuming = true;
		for (const window of windows) {
			const part = await windowFiles(window, resuming || !!o.everySaved);
			resuming &&= part.resumed;
			first ??= part.facts;
			const frames = await joinWindow(joined, rungs, window, part);
			// One save at a time; the next window is encoded meanwhile
			await saving;
			if (part.resumed) saved = window.index + 1;
			// Only an unbroken row is of use to the next attempt: after one that could not be saved, none is
			saving = (part.resumed || saved !== window.index ? Promise.resolve(false) : save(`w${window.index}`, rungs.map((r) => [`w${window.index}-${r.name}.mp4`, part.files[r.name]]), part.facts)).then(async (kept) => {
				if (kept) saved = window.index + 1;
				await rm(part.at, { recursive: true, force: true });
				o.onProgress(windowStart(window) + (frames * window.rate.den) / window.rate.num, saved);
			});
			// Awaited before the next save; until then a failure of it is not an unhandled one
			saving.catch(() => undefined);
			if (part.resumed) log('window resumed', { window: window.index, of: windows.length });
		}
		await saving;
	};
	try {
		if (o.split) {
			await encodeSplit({
				...o, split: o.split, stopSaved,
				join: async (window, part) => {
					first ??= part.facts;
					await joinWindow(joined, rungs, window, part);
				},
			});
		} else await oneByOne();
		if (o.stopping()) await stopSaved();

		const rates = {};
		for (const r of rungs) rates[r.name] = await joined[r.name].finish();
		if (audio) {
			const { value, error } = await audioDone;
			if (error) throw error;
			const own = fragmentTimes(await readRange(value.file, value.playlist.segments[0].range));
			await audio.start(Buffer.from(first.sound.init, 'base64'));
			await audio.add(value.file, value.playlist, { tfdt: first.sound.times.tfdt - own.tfdt, sidx: first.sound.times.sidx - own.sidx });
			rates[AUDIO_RENDITION] = await audio.finish();
		}
		await writeFile(join(out, 'master.m3u8'), publishedMaster(joinedMaster(first.master, rates), { hasAudio: info.hasAudio }));
		log('windows joined', { windows: windows.length, bytes: rungs.reduce((n, r) => n + joined[r.name].target.bytes, 0) });
	} finally {
		ended.abort();
		await Promise.allSettled([saving, audioDone]);
		await Promise.all([...Object.values(joined), ...(audio ? [audio] : [])].map((rendition) => rendition.close()));
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

/** FFmpeg's master of the first window with the bitrates of the whole renditions. */
export function joinedMaster(master, rates) {
	const variant = (name, attrs) => {
		const { peak, average } = rates[name];
		const kept = ['RESOLUTION', 'FRAME-RATE', 'CODECS'].filter((k) => attrs[k]).map((k) => (k === 'CODECS' ? `CODECS="${attrs[k]}"` : `${k}=${attrs[k]}`));
		return [`#EXT-X-STREAM-INF:${[`BANDWIDTH=${Math.round(peak)}`, `AVERAGE-BANDWIDTH=${Math.round(average)}`, ...kept].join(',')}`, `${name}/index.m3u8`];
	};
	return ['#EXTM3U', ...masterVariants(master).flatMap((v) => variant(v.rung, v.attrs)), ...(rates[AUDIO_RENDITION] ? variant(AUDIO_RENDITION, {}) : [])].join('\n');
}
