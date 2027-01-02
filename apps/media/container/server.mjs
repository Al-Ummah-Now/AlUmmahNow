import { differenceHash } from './difference-hash.mjs';
import { renderStudioTitles } from './studio-export.mjs';
// FFmpeg transcode server, one job per container (apps/media/src/transcoder.ts).
//
// The container has no internet. Everything goes through the Worker's outbound
// handlers:
//   GET  http://source.internal/src        the original upload (Range requests)
//   GET  http://rendition.internal/<rel>   what this job (or the ready rendition's) has uploaded: the MP4 is made from it
//   PUT  http://media.internal/<key>       one object into R2
//   GET|PUT http://work.internal/<name>    this job's finished work, for its next attempt (windowed-encode.mjs)
//   POST http://control.internal/event     progress / ready / failed
//   POST http://split.internal/<op>        which window of a long encode is whose (split-encode.mjs)
//   PUT  http://review.internal/<key>      review media (frames, audio, manifest) under review/<videoId>/<rev>/
//   GET  http://staging.internal/<rel>     renditions the creator pre-encoded in desktop Studio (D11; read only)
//   GET  http://audioin.internal/src       an uploaded audio track's file (audio-track jobs)
//   PUT  http://audioout.internal/<key>    the normalised track.m4a (audio-track jobs)
//   GET  http://trackin.internal/<trackId> a normalised track.m4a (package jobs)
//   GET|PUT http://pkg.internal/<key>      the demuxed package under <prefix>/a/ and its master_a<n>.m3u8
//   GET  http://profilein.internal/<n>     the n-th review audio chunk of an audio profile job (read only)
//
// API (from the Worker): POST /jobs { jobId, prefix, attempt }, GET /status, GET /health;
// POST /windows { jobId, … } instead of a job of its own: windows of a long encode for the container that joins them.
import { createServer } from 'node:http';
import { readJobJson } from './request.mjs';
import { tooLong } from './limits.mjs';
import { errorReason } from './errors.mjs';
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { openOriginalInput, originalBytes } from './original-input.mjs';
import { colourOf, colourPlan, cubeText, hasHdrData, SDR_TAGS, toSdrFilters } from './colour.mjs';
import { masks, maskSize, ORIGINAL_TRACK, WOMEN_AUDIO_MASTER, womenArgs, womenAudioMaster, womenSource } from './women.mjs';
import { AUDIO_RENDITION, bandwidthOf, displaySize, ffmpegArgs, hasSharedAudio, ladderFor, MP4_FILE, mp4Args, mp4Rung, playlistFiles, progressSeconds, publishedMaster, segmentCount, stillsArgs, stillWithFallbacks, STREAM_FILE } from './ladder.mjs';
import { noVideoStreamError, SourceFacts, sourceChanged, streamFacts } from './source-facts.mjs';
import { RungTracker, uploadByPlan, uploadPlan } from './rungs.mjs';
import { ENVELOPE_RATE, MATCH_FRAME_SIZE, audioMatches, avcCodec, byteRangeProblem, contentMatches, envelope, frameDistance, masterPlaylist, matchFilters, matchTimes, mediaPlaylist, offeredRungs, parseMediaPlaylist, renditionBitrates, prebuiltError, renditionFiles, sharedAudioMaster, stagedPathAllowed, verifyRenditions } from './prebuilt.mjs';
import { audioFailure, audioStreams, folderUploadOrder, masterVariants, normaliseArgs, packageMaster, splitRungArgs, TRACK_FILE, trackHlsArgs } from './audio.mjs';
import { writeThumbnailChoices } from './thumbnail-choices.mjs';
import { MULTIPART_ABOVE, PART_BYTES, putMultipart, ROLLING_PART_BYTES, RollingUpload, usesMultipart } from './multipart.mjs';
import { folderBytes, gigabytes, outputRolls, roomOn } from './disk.mjs';
import { openRendition } from './rendition-input.mjs';
import { rollingPass } from './rolling-pass.mjs';
import { audioProfileArgs, buildAudioProfile, concatList, createProfileCollector, profileDuration } from './audio-profile.mjs';
import { diskFull, drained, encodeInWindows, encodeKey, onePassInstead, windowsFor } from './windowed-encode.mjs';
import { helpEncode, splitTable } from './split-encode.mjs';
import { encodeWindows } from './windows.mjs';
import { audioArgs, captionAudioManifestFor, captionAudioWindow, FRAME_FILES_MAX, frameFilesOver, frameInterval, frameTimes, framesArgs, manifestFor, reviewRung, reviewVariant, thinFrames } from './review.mjs';

const PORT = Number(process.env.TRANSCODER_PORT ?? 8080);
const WORK = process.env.TRANSCODER_WORK_DIR ?? '/tmp/work';
const CHUNK = 64 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 6;
/** Bunny file the current job's source came from (x-media-source from the Worker) */
let sourceFile;

/** @type {{ jobId: string, status: string, progress: number, error?: string, startedAt: number } | null} */
let current = null;
/** A live recording review, caption audio or audio track job is running (POST /review, /audio, /audio-*) */
let reviewing = false;
/** Where the current job is, for failure reports: fetch_source | probe | encode | stills | upload */
let stage = { name: 'start', detail: undefined };
let sourceBytesSoFar = 0;
/** What the current job's source is (source-facts.mjs); null until it is downloaded */
let sourceFacts = null;
/** The read of the whole original that makes them, when it goes on beside the encode */
let sourceReading = null;
/** What ffprobe said of its streams: part of the facts */
let probedStreams = {};
/**
 * The multipart upload a failure report shows (TranscodeFailure.multipart): the one that failed, else
 * the last one to change. Null while no file of the job went up in parts.
 * @type {import('./multipart.mjs').MultipartState | null}
 */
let multipartState = null;
/** Per-rung state of the current job (null before the probe) */
let tracker = null;
let stderr = '';
const stderrLines = () => stderr.split('\n').filter((line) => line.trim()).slice(-20);
function diagnostics() {
	return {
		stage: stage.name,
		...(stage.detail ? { stageDetail: stage.detail } : {}),
		...(multipartState ? { multipart: multipartState } : {}),
		source: { ...(sourceFile ? { file: sourceFile } : {}), bytes: sourceBytesSoFar },
		stderrTail: stderrLines(),
	};
}
function setStage(name, detail) {
	stage = { name, detail };
}

const log = (msg, extra = {}) => process.stdout.write(JSON.stringify({ at: new Date().toISOString(), msg, jobId: current?.jobId, ...extra }) + '\n');

async function retrying(what, fn, tries = 5, backoffMs = null, { stopOnFatal = false } = {}) {
	let last;
	for (let i = 0; i < tries; i++) {
		try {
			return await fn();
		} catch (error) {
			last = error;
			if (stopOnFatal && error?.fatal) throw error;
			log(`${what} failed, retrying`, { attempt: i + 1, error: String(error?.message || error) });
			await new Promise((r) => setTimeout(r, backoffMs ?? 1000 * 2 ** i));
		}
	}
	throw last;
}

async function event(body) {
	try {
		await retrying('event', async () => {
			const res = await fetch('http://control.internal/event', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
			if (!res.ok && res.status >= 500) throw new Error(`event HTTP ${res.status}`);
		}, 3);
	} catch (error) {
		log('event lost', { error: String(error) });
	}
}

/**
 * Download in bounded ranges, streaming to disk and retrying only the range that failed.
 * @param {string} dest
 * @param {string} [url]
 * @param {{ update: (chunk: Uint8Array) => void } | null} [reader]
 * @param {{ fetchFn?: typeof fetch, backoffMs?: number | null, room?: number }} [opts] `room`: bytes the disk has for it
 */
async function download(dest, url = 'http://source.internal/src', reader = null, { fetchFn = fetch, backoffMs = null, room = Infinity } = {}) {
	let offset = 0;
	let total = Infinity;
	const chunks = async function* () {
		while (offset < total) {
			const end = offset + CHUNK - 1;
			let failures = 0;
			while (offset <= end && offset < total) {
				try {
					const res = await fetchFn(url, { headers: { range: `bytes=${offset}-${end}` } });
					if (res.status === 404) {
						const why = (await res.text().catch(() => '')).trim();
						throw Object.assign(new Error(why || 'source_missing'), { fatal: why !== 'source_unavailable' });
					}
					const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') || '');
					const bounded = res.status === 206 && range && Number(range[1]) === offset;
					const whole = res.status === 200 && offset === 0;
					if (!res.body || (!bounded && !whole)) {
						await res.body?.cancel();
						throw new Error(`source HTTP ${res.status}`);
					}
					sourceFile = res.headers.get('x-media-source') || sourceFile;
					if (bounded) total = Number(range[3]);
					if (total > room && total !== Infinity) {
						await res.body.cancel();
						throw Object.assign(new Error(`source_too_large: the file is ${gigabytes(total)} and ${gigabytes(room)} of disk is free`), { fatal: true });
					}
					for await (const bytes of res.body) {
						reader?.update(bytes);
						offset += bytes.byteLength;
						sourceBytesSoFar = offset;
						yield bytes;
					}
					if (whole) {
						const len = Number(res.headers.get('content-length'));
						// Node fetch decompresses transparently while keeping Content-Length (compressed bytes).
						if (!res.headers.get('content-encoding') && Number.isFinite(len) && len > 0 && offset !== len) {
							throw new Error('source stream ended early');
						}
						total = offset;
					}
					if (bounded && offset !== Number(range[2]) + 1) throw new Error('source range ended early');
					break;
				} catch (error) {
					if (error?.fatal || ++failures >= 5) throw error;
					log('source range failed, retrying', { offset, error: errorReason(error) });
					await new Promise((resolve) => setTimeout(resolve, backoffMs ?? 1000 * 2 ** (failures - 1)));
				}
			}
		}
	};
	await pipeline(Readable.from(chunks()), createWriteStream(dest));
	if (offset === 0) throw Object.assign(new Error('source_empty'), { fatal: true });
	if (offset !== total) throw new Error('source ended early');
	return offset;
}

/**
 * Originals (and Studio exports) large enough to compete with the outputs for the container's 20 GB of disk:
 * read in place.
 * @param {{ fetchFn?: typeof fetch, backoffMs?: number | null }} [opts]
 */
const largeOriginal = async (opts = {}) => {
	const source = await sourceInfo(opts);
	if (!source || source.size < 5 * 1024 ** 3) return null;
	if (source.file === 'original' && source.uploadId) return { size: source.size, uploadId: source.uploadId };
	// A Studio export never changes under its key, which the job names
	return source.file === 'studio' ? { size: source.size, file: 'studio' } : null;
};

/**
 * The kept R2 original behind source.internal (size and pinned upload id), when the source is one and
 * is at least `minBytes`; null for Bunny or Studio sources, which FFmpeg can read by range directly.
 * @param {{ fetchFn?: typeof fetch, backoffMs?: number | null, minBytes?: number }} [opts]
 */
async function keptOriginal({ minBytes = 0, ...opts } = {}) {
	const source = await sourceInfo(opts);
	return source?.file === 'original' && source.uploadId && source.size >= minBytes ? { size: source.size, uploadId: source.uploadId } : null;
}

/** What source.internal has, from a request for its first byte; null when that says no size. */
async function sourceInfo({ fetchFn = fetch, backoffMs = null } = {}) {
	const res = await retrying('source probe', async () => {
		const r = await fetchFn('http://source.internal/src', { headers: { range: 'bytes=0-0' } });
		if (r.status >= 500) {
			await r.body?.cancel();
			throw new Error(`source HTTP ${r.status}`);
		}
		return r;
	}, 5, backoffMs);
	await res.body?.cancel();
	const size = Number(/^bytes 0-0\/(\d+)$/.exec(res.headers.get('content-range') || '')?.[1]);
	return res.status === 206 && Number.isSafeInteger(size) && size > 0 ? { size, file: res.headers.get('x-media-source'), uploadId: res.headers.get('x-original-upload') } : null;
}

/** One poster attempt may run this long */
const STILL_TIMEOUT_MS = 60_000;

function run(cmd, args, onLine, timeoutMs, signal, onSpawn) {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...(signal ? { signal, killSignal: 'SIGKILL' } : {}) });
		onSpawn?.(p);
		// A process that outlives timeoutMs is killed and fails with its own error (timedOut), never as "no frame"
		let timedOut = false;
		const timer = timeoutMs ? setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, timeoutMs) : null;
		let stdout = '';
		let tail = '';
		p.stdout.on('data', (d) => {
			const s = d.toString();
			if (onLine) for (const line of s.split('\n')) onLine(line);
			else stdout += s;
		});
		p.stderr.on('data', (d) => {
			tail = (tail + d.toString()).slice(-4000);
			stderr = tail;
		});
		p.on('error', (e) => {
			if (timer) clearTimeout(timer);
			reject(e);
		});
		p.on('close', (code, signal) => {
			if (timer) clearTimeout(timer);
			if (code === 0) resolve(stdout);
			else if (timedOut) reject(Object.assign(new Error(`${cmd} timed out after ${timeoutMs} ms`), { timedOut: true, stderrTail: stderrLines() }));
			else reject(Object.assign(new Error(signal ? `${cmd} killed by ${signal}` : `${cmd} exited ${code}`), { stderrTail: stderrLines(), exitCode: code, stopReason: signal ?? undefined }));
		});
	});
}

/** A command's stdout as bytes (raw frames, PCM), killed after `timeoutMs`. */
function runBuffer(cmd, args, timeoutMs = 120_000) {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
		const chunks = [];
		const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
		p.stdout.on('data', (d) => chunks.push(d));
		p.on('error', (e) => {
			clearTimeout(timer);
			reject(e);
		});
		p.on('close', (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(Buffer.concat(chunks));
			else reject(Object.assign(new Error(`${cmd} exited ${code}`), { exitCode: code }));
		});
	});
}

/** ffmpeg with every stderr line kept (showinfo prints frame times there). */
function runCollectingStderr(cmd, args) {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
		const lines = [];
		let partial = '';
		p.stderr.on('data', (d) => {
			const parts = (partial + d.toString()).split('\n');
			partial = parts.pop() ?? '';
			for (const l of parts) if (l.includes('showinfo')) lines.push(l);
		});
		p.on('error', reject);
		p.on('close', (code) => (code === 0 ? resolve(lines) : reject(Object.assign(new Error(`${cmd} exited ${code}`), { exitCode: code }))));
	});
}

/** ffmpeg whose every stderr line goes to `onLine` as it comes (the audio profile's numbers), killed after `timeoutMs`. */
function runStderrLines(cmd, args, onLine, timeoutMs) {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
		const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
		let partial = '';
		let tail = [];
		p.stderr.on('data', (d) => {
			const parts = (partial + d.toString()).split('\n');
			partial = parts.pop() ?? '';
			for (const l of parts) {
				onLine(l);
				if (!l.startsWith('[Parsed_')) tail = [...tail.slice(-19), l];
			}
		});
		p.on('error', (e) => {
			clearTimeout(timer);
			reject(e);
		});
		p.on('close', (code, signal) => {
			clearTimeout(timer);
			if (partial) onLine(partial);
			if (code === 0) resolve();
			else reject(Object.assign(new Error(signal ? `${cmd} killed by ${signal}` : `${cmd} exited ${code}`), { exitCode: code, stderrTail: tail }));
		});
	});
}

/** An hour of audio decodes in seconds; a source read over HTTP is the slow case. */
const AUDIO_PROFILE_TIMEOUT_MS = 45 * 60_000;

/**
 * Shorts suggestions (AUN-SHORTS-SUGGEST §6): profile.v1.json for one revision, from the review audio
 * chunks (profilein.internal) or the source itself (source.internal), uploaded under the job's prefix.
 * @returns {Promise<{ profileKey: string, source: 'review' | 'original', durationSec: number }>}
 */
async function runAudioProfile(job) {
	const dir = join(WORK, 'audio-profile');
	await rm(dir, { recursive: true, force: true });
	await mkdir(dir, { recursive: true });
	try {
		let durationSec = 0;
		if (job.source === 'original') {
			const meta = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', job.inputs[0]]));
			if (!(meta.streams || []).some((s) => s.codec_type === 'audio')) throw Object.assign(new Error('no_audio'), { fatal: true, status: 422 });
			durationSec = Number(meta.format?.duration) || 0;
		}
		const list = join(dir, 'inputs.ffconcat');
		if (job.inputs.length > 1) await writeFile(list, concatList(job.inputs));
		const collector = createProfileCollector();
		await runStderrLines('ffmpeg', audioProfileArgs({ inputs: job.inputs, list }), collector.line, AUDIO_PROFILE_TIMEOUT_MS);
		const collected = collector.result();
		if (job.source === 'original' && durationSec > 5) {
			const got = profileDuration(collected);
			if (got < durationSec - 5) throw new Error(`audio profile truncated (${got}s of ${durationSec.toFixed(1)}s)`);
		}
		const profile = buildAudioProfile({
			collected, videoId: job.videoId, rev: job.rev, source: job.source, now: new Date().toISOString(),
			// The frames end where the audio ends; the container's duration only covers a stream cut short
			...(collected.rms.length ? {} : { durationSec }),
		});
		const file = join(dir, 'profile.json');
		await writeFile(file, JSON.stringify(profile));
		await put(job.key, file, 'review.internal');
		return { profileKey: job.key, source: job.source, durationSec: profile.durationSec };
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

/** What POST /audio-profile accepts: exact inputs and an exact key, nothing else (the Worker binds the hosts). */
function audioProfileJobOk(job) {
	if (!job || !SAFE_JOB.test(job.jobId || '') || !SAFE_VIDEO.test(job.videoId || '') || !/^[a-z0-9]{8,32}$/.test(job.rev || '')) return false;
	if (job.key !== `shorts-audio/${job.videoId}/${job.rev}/profile.v1.json` || !Array.isArray(job.inputs) || !job.inputs.length) return false;
	if (job.source === 'original') return job.inputs.length === 1 && job.inputs[0] === 'http://source.internal/src';
	return job.source === 'review' && job.inputs.length <= 64 && job.inputs.every((url, i) => url === `http://profilein.internal/${i}`);
}

/** Tests make it small */
const frameFilesMax = Number(process.env.TRANSCODER_FRAME_FILES) || FRAME_FILES_MAX;
/** The name FFmpeg gives the n-th frame (review.mjs framesArgs). */
const frameFile = (n) => `${String(n).padStart(6, '0')}.jpg`;

/**
 * Pre-publication review (docs/specs/VIDEO-REVIEW.md §5): frames every `interval` seconds plus scene
 * cuts (near-duplicates dropped), and 16 kHz audio chunks, uploaded under the job's review prefix,
 * the manifest last. Never fails the transcode: returns { manifestKey } or { failed: true }.
 */
async function extractReview(job, src, info, audioSrc = src) {
	const dir = join(WORK, 'review');
	try {
		await rm(dir, { recursive: true, force: true });
		await mkdir(join(dir, 'frames'), { recursive: true });
		await mkdir(join(dir, 'audio'), { recursive: true });
		const { interval, capped } = frameInterval(info.durationSeconds, job.review);
		const written = async () => (await readdir(join(dir, 'frames'))).filter((f) => f.endsWith('.jpg')).map((f) => Number.parseInt(f, 10)).sort((a, b) => a - b);
		let step = 1;
		const prune = async () => {
			const over = frameFilesOver(await written(), step, frameFilesMax);
			step = over.step;
			for (const n of over.drop) await rm(join(dir, 'frames', frameFile(n)), { force: true });
		};
		let extracted = false;
		const extracting = runCollectingStderr('ffmpeg', framesArgs({ input: src, out: join(dir, 'frames'), interval, sceneThreshold: job.review.sceneThreshold, plan: info.plan, cube: info.cube })).finally(() => { extracted = true; });
		const pruning = (async () => {
			while (!extracted) {
				await prune();
				await Promise.race([new Promise((r) => setTimeout(r, 1000)), extracting.catch(() => undefined)]);
			}
		})();
		pruning.catch(() => undefined);
		const times = frameTimes(await extracting);
		await pruning;
		await prune();
		const files = await written();
		const frames = thinFrames(files.map((n) => ({ file: frameFile(n), atMs: times[n - 1] ?? Math.round((n - 1) * interval * 1000) })), job.review.maxFrames);
		let audioCount = 0;
		if (info.hasAudio) {
			await run('ffmpeg', audioArgs({ input: audioSrc, out: join(dir, 'audio') }));
			audioCount = (await readdir(join(dir, 'audio'))).filter((f) => f.endsWith('.mp3')).length;
		}
		for (let i = 0; i < frames.length; i += UPLOAD_CONCURRENCY) {
			await Promise.all(frames.slice(i, i + UPLOAD_CONCURRENCY).map((f) => put(`${job.reviewPrefix}frames/${f.file}`, join(dir, 'frames', f.file), 'review.internal')));
		}
		for (let i = 0; i < audioCount; i++) {
			const name = `${String(i).padStart(3, '0')}.mp3`;
			await put(`${job.reviewPrefix}audio/${name}`, join(dir, 'audio', name), 'review.internal');
		}
		const manifest = manifestFor({ videoId: job.videoId, rev: job.rev, prefix: job.reviewPrefix, durationSeconds: info.durationSeconds, frames, audioCount, capped: capped || step > 1 || files.length > frames.length, now: new Date().toISOString() });
		await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
		await put(`${job.reviewPrefix}manifest.json`, join(dir, 'manifest.json'), 'review.internal');
		log('review media', { frames: frames.length, audio: audioCount, capped: manifest.capped });
		return { manifestKey: `${job.reviewPrefix}manifest.json` };
	} catch (error) {
		log('review media failed', { error: String(error?.message || error) });
		return { failed: true };
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

async function probe(file, { remoteReadFailed } = {}) {
	let raw;
	try {
		raw = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]);
	} catch (error) {
		const readErr = remoteReadFailed?.();
		if (readErr) throw new Error(`source_read_failed: ${errorReason(readErr)}`);
		throw error;
	}
	const readErr = remoteReadFailed?.();
	if (readErr) throw new Error(`source_read_failed: ${errorReason(readErr)}`);
	const json = JSON.parse(raw);
	probedStreams = streamFacts(json);
	if (sourceFacts) sourceFacts = { ...sourceFacts, ...probedStreams };
	const v = (json.streams || []).find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
	if (!v) {
		await sourceReading;
		throw noVideoStreamError(json, sourceFacts);
	}
	const rotation = Number(v.tags?.rotate ?? (v.side_data_list || []).find((d) => d.rotation !== undefined)?.rotation ?? 0);
	const [num, den] = String(v.avg_frame_rate || v.r_frame_rate || '0/1').split('/').map(Number);
	const size = displaySize({ width: v.width, height: v.height, rotation });
	return {
		...size,
		codec: v.codec_name,
		colour: colourOf(v),
		fps: den ? num / den : 0,
		rate: v.r_frame_rate,
		format: json.format?.format_name,
		startTime: Number(json.format?.start_time) || 0,
		durationSeconds: Number(json.format?.duration) || Number(v.duration) || 0,
		hasAudio: (json.streams || []).some((s) => s.codec_type === 'audio'),
	};
}

async function walk(dir) {
	const out = [];
	for (const e of await readdir(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		if (e.isDirectory()) out.push(...(await walk(p)));
		else out.push(p);
	}
	return out;
}

/** Files above this go up as a stream (the progressive MP4 of a long video is hundreds of MB). */
const STREAM_ABOVE = 32 * 1024 * 1024;
/** Tests shrink the multipart threshold and part size (the defaults are multipart.mjs's) */
const multipartAbove = Number(process.env.TRANSCODER_MULTIPART_ABOVE) || MULTIPART_ABOVE;
const multipartPartBytes = Number(process.env.TRANSCODER_MULTIPART_PART_BYTES) || PART_BYTES;
/** Tests skip the waits between multipart retries (null: 1 s, 2 s, 4 s …) */
const multipartBackoffMs = process.env.TRANSCODER_MULTIPART_BACKOFF_MS ? Number(process.env.TRANSCODER_MULTIPART_BACKOFF_MS) : null;
/** The hosts that take a file in parts (multipart.ts on the Worker side) */
const MULTIPART_HOSTS = new Set(['media.internal', 'mp4.internal']);

/** The failed one stays in the report: neither a later upload nor one that only ended with it replaces it. */
function noteMultipart(s) {
	const over = multipartState && ['aborted', 'abort_failed', 'create_failed'].includes(multipartState.state);
	if ((over || multipartState?.failedPart) && !(s.failedPart && (!multipartState.failedPart || s.uploadId === multipartState.uploadId))) return;
	multipartState = s;
}

/** Tests: smaller parts of an output uploaded as it is written, and a smaller disk (its size, disk.mjs roomOn) */
const rollingPartBytes = Number(process.env.TRANSCODER_ROLLING_PART_BYTES) || ROLLING_PART_BYTES;
const diskLimit = Number(process.env.TRANSCODER_DISK_BYTES) || 0;
/** More tries than a finished file gets, 4 minutes in all: one pass that loses its upload starts from zero. */
const ROLLING_TRIES = 8;

/** A rendition's one file, uploaded while it is written (the output does not fit the disk: disk.mjs). */
const rollingUpload = (prefix, rendition) => new RollingUpload({
	host: 'media.internal', key: `${prefix}/${rendition}/${STREAM_FILE}`, label: `${rendition}/${STREAM_FILE}`, partBytes: rollingPartBytes, log,
	retrying: (what, fn) => retrying(what, fn, ROLLING_TRIES, multipartBackoffMs, { stopOnFatal: true }),
	onState: noteMultipart,
});

/**
 * One file into R2 through the outbound handler `host`. Above multipartAbove it goes in parts (one
 * R2 PUT holds at most 5 GiB, and a single-file rendition of a long video is larger); each part is
 * retried on its own and a failed upload is aborted. Only MULTIPART_HOSTS take parts.
 */
async function put(key, file, host = 'media.internal', { tries = 5, backoffMs = null } = {}) {
	const size = (await stat(file)).size;
	if (MULTIPART_HOSTS.has(host) && usesMultipart(size, { above: multipartAbove })) {
		log('multipart upload', { key, size, partBytes: multipartPartBytes });
		await putMultipart({
			host, key, file, size, partBytes: multipartPartBytes, log,
			label: key.split('/').slice(-2).join('/'),
			retrying: (what, fn) => retrying(what, fn, 5, multipartBackoffMs, { stopOnFatal: true }),
			onState: noteMultipart,
		});
		return size;
	}
	await retrying(`put ${key}`, async () => {
		const stream = size > STREAM_ABOVE;
		const body = stream ? Readable.toWeb(createReadStream(file)) : await readFile(file);
		const res = await fetch(`http://${host}/${key}`, { method: 'PUT', body, headers: { 'content-length': String(size) }, ...(stream ? { duplex: 'half' } : {}) });
		if (!res.ok) throw new Error(`put ${key} HTTP ${res.status}`);
	}, tries, backoffMs);
	return size;
}

/**
 * GET one object of the ready rendition (rendition.internal, read only, this job's prefix) into a
 * file, streamed to disk: a single-file rung of a long video is gigabytes, more than the container's memory. `once`: what is not there is not asked for again.
 */
async function fetchRendition(rel, dest, { once = false } = {}) {
	await retrying(`get ${rel}`, async () => {
		const res = await fetch(`http://rendition.internal/${rel}`);
		if (res.status === 404) throw Object.assign(new Error(`rendition_missing ${rel}`), { fatal: true });
		if (!res.ok) throw new Error(`get ${rel} HTTP ${res.status}`);
		if (!res.body) return writeFile(dest, Buffer.alloc(0));
		await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
	}, 5, null, { stopOnFatal: once });
}

/**
 * GET one pre-encoded file (staging.internal, this job's staging prefix, read only) into a file, streamed
 * to disk: a single-file rendition of a long video is gigabytes. False when it is not there.
 */
async function fetchStaged(rel, dest) {
	return retrying(`staged ${rel}`, async () => {
		const res = await fetch(`http://staging.internal/${rel}`);
		if (res.status === 404) {
			await res.arrayBuffer().catch(() => undefined);
			return false;
		}
		if (!res.ok) throw new Error(`staged ${rel} HTTP ${res.status}`);
		if (!res.body) await writeFile(dest, Buffer.alloc(0));
		else await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
		return true;
	});
}

/** A first segment larger than this is not read for probing (the bitrate check refuses it anyway). */
const PROBE_SEGMENT_MAX_BYTES = 64 * 1024 * 1024;

/** A whole file, or the byte range of it. */
async function readPart(path, range) {
	if (!range) return readFile(path);
	const fh = await open(path, 'r');
	try {
		const buf = Buffer.alloc(range.length);
		const { bytesRead } = await fh.read(buf, 0, range.length, range.offset);
		return buf.subarray(0, bytesRead);
	} finally {
		await fh.close();
	}
}

/** init + the first segment as a playable file (byte ranges of one file, or two files), for ffprobe. */
async function joined(dir, pl) {
	const seg = pl.segments[0];
	const file = join(dir, `.check-first.mp4`);
	await writeFile(file, Buffer.concat([await readPart(join(dir, pl.init), pl.initRange), await readPart(join(dir, seg.file), seg.range)]));
	return file;
}

async function probeRendition(dir, pl) {
	const first = pl.segments[0];
	if ((first.range?.length ?? 0) > PROBE_SEGMENT_MAX_BYTES || (pl.initRange?.length ?? 0) > PROBE_SEGMENT_MAX_BYTES) return null;
	const file = await joined(dir, pl);
	try {
		const json = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', file]));
		const v = (json.streams || []).find((x) => x.codec_type === 'video');
		const a = (json.streams || []).find((x) => x.codec_type === 'audio');
		const keys = (await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', file]))
			.split('\n')
			.map((l) => Number(l.trim().replace(/,$/, '')))
			.filter((n) => Number.isFinite(n));
		// HDR metadata sits in the container or in the first frame's SEI
		const firstFrame = JSON.parse(await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#1', '-show_frames', '-print_format', 'json', file]));
		const hdrData = [v, ...(firstFrame.frames || [])].some((x) => hasHdrData(x));
		return {
			...(v ? { video: { codec: v.codec_name, width: v.width, height: v.height, pixFmt: v.pix_fmt, profile: v.profile, level: v.level, keyframeSeconds: keys, colour: { ...colourOf(v), hdrData } } } : {}),
			...(a ? { audio: { codec: a.codec_name, channels: a.channels } } : {}),
		};
	} catch (error) {
		log('prebuilt probe failed', { error: String(error.message) });
		return null;
	} finally {
		await rm(file, { force: true });
	}
}

const FRAME_TIMEOUT_MS = 30_000;
const EXACT_FRAME_TIMEOUT_MS = 120_000;
/** Frames per rung that may be decoded from the start when a seek fails; more counts as a mismatch. */
const EXACT_FRAMES_PER_RUNG = 2;

/**
 * One frame at `t` seconds as a tiny grey thumbnail (MATCH_FRAME_SIZE), or null. Seeks on the input
 * first (fast); `exact` decodes from the start instead, for files whose index does not seek there.
 */
async function greyFrame(input, t, exact = false, sdr = '') {
	const { width, height } = MATCH_FRAME_SIZE;
	const seek = ['-ss', String(t)];
	try {
		const buf = await runBuffer('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', ...(exact ? [] : seek), '-i', input, '-frames:v', '1', '-vf', matchFilters({ sdr, ...(exact ? { from: t } : {}) }), '-f', 'rawvideo', 'pipe:1'], exact ? EXACT_FRAME_TIMEOUT_MS : FRAME_TIMEOUT_MS);
		return buf.length === width * height ? buf : null;
	} catch {
		return null;
	}
}

/** The loudness envelope of a file's first audio track. */
async function loudness(input) {
	// Decoding audio runs far faster than real time; a stuck decode is stopped
	return envelope(await runBuffer('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', '-i', input, '-map', 'a:0', '-ac', '1', '-ar', String(ENVELOPE_RATE), '-f', 's16le', 'pipe:1'], 15 * 60_000));
}

/**
 * Do the pre-encoded renditions show and sound like the source (prebuilt.mjs contentMatches)? Every
 * rung is compared at fresh random times; the source's frames are grabbed once per time. With
 * `audioPlaylist` (the shared audio rendition) the rungs are video only: their pictures are compared,
 * and the sound once, from the audio rendition.
 */
async function compareRungs(src, playlists, info, audioPlaylist) {
	const times = matchTimes(info.durationSeconds, undefined, () => randomInt(0, 1_000_000) / 1_000_000);
	// The source as viewers get it: an HDR one is tone mapped before it is compared. Both sides are read
	// as BT.709, which is what the encode tags every rung: FFmpeg reads an untagged picture's grey
	// differently from a tagged one (~13 of 255), and older clients' rungs may carry no tags
	const sdr = toSdrFilters(info.plan, { cube: info.cube }) || SDR_TAGS;
	const sourceFrames = [];
	for (const t of times) sourceFrames.push(await greyFrame(src, t, false, sdr));
	let sourceEnvelope = null;
	if (info.hasAudio) {
		try {
			sourceEnvelope = await loudness(src);
		} catch {
			return { ok: false, reason: 'audio_mismatch', rung: Object.keys(playlists)[0] };
		}
	}
	let sourceExact = 0;
	for (const [name, playlist] of Object.entries(playlists)) {
		const frameDistances = [];
		let exact = 0;
		for (let i = 0; i < times.length; i++) {
			let frame = await greyFrame(playlist, times[i], false, SDR_TAGS);
			let reference = sourceFrames[i];
			// Some files do not seek everywhere (e.g. some muxers' last segment): decode up to the instant
			// before calling it a mismatch, a couple of times per rung at most (a file that never seeks
			// is refused rather than decoded over and over)
			if (!frame && exact < EXACT_FRAMES_PER_RUNG) {
				exact++;
				frame = await greyFrame(playlist, times[i], true, SDR_TAGS);
			}
			if (frame && !reference && sourceExact < EXACT_FRAMES_PER_RUNG) {
				sourceExact++;
				reference = sourceFrames[i] = await greyFrame(src, times[i], true, sdr);
			}
			frameDistances.push(frameDistance(reference, frame));
		}
		let renditionEnvelope = null;
		if (sourceEnvelope && !audioPlaylist) {
			try {
				renditionEnvelope = await loudness(playlist);
			} catch {
				return { ok: false, reason: 'audio_mismatch', rung: name };
			}
		}
		const verdict = contentMatches({ frameDistances, sourceEnvelope: audioPlaylist ? null : sourceEnvelope, renditionEnvelope });
		if (!verdict.ok) return { ...verdict, rung: name };
	}
	if (audioPlaylist) {
		let heard = null;
		try {
			heard = sourceEnvelope ? await loudness(audioPlaylist) : null;
		} catch {
			heard = null;
		}
		if (!sourceEnvelope || !audioMatches(sourceEnvelope, heard)) return { ok: false, reason: 'audio_mismatch', rung: AUDIO_RENDITION };
	}
	return { ok: true };
}

/**
 * The disk the check of these staged renditions takes, with the MP4 of one: what their playlists say of their
 * single files (nothing for a playlist that is missing, unsound or of separate files; the checks say so).
 */
async function stagedBytes(names, rungs, staged, dir) {
	const sizes = {};
	const file = join(dir, '.staged.m3u8');
	for (const name of names) {
		if (!(await staged(`${name}/index.m3u8`, file))) continue;
		const playlist = parseMediaPlaylist(await readFile(file, 'utf8'), { byteRange: true });
		const last = playlist.ok ? playlist.segments.at(-1)?.range : undefined;
		if (last) sizes[name] = last.offset + last.length;
	}
	await rm(file, { force: true });
	return Object.values(sizes).reduce((n, size) => n + size, 0) + (sizes[mp4Rung(rungs)?.name] ?? 0) + (sizes[AUDIO_RENDITION] ?? 0);
}

/**
 * D11: use the renditions the creator encoded in desktop Studio when they match, exactly, what this
 * server would have encoded for this source (prebuilt.mjs). On a pass the renditions sit in `out` with
 * our own media and master playlists and the encode is skipped; anything else leaves `out` empty and
 * says why, and the normal encode runs. Never throws.
 * Either layout is taken: video-only rungs beside one shared `audio` rendition, each one byte-range
 * stream.mp4 (the server's own; `sharedAudio` in the answer), or init + segments with the audio in
 * every rung (older encoders).
 */
async function usePrebuilt(job, src, info, rungs, out) {
	const names = rungs.map((r) => r.name);
	// Where the check was, for an unexpected failure: the staged file being read, or the rung and step
	let step = '';
	const staged = (rel, dest) =>
		fetchStaged(rel, dest).catch((error) => {
			throw Object.assign(error instanceof Error ? error : new Error(String(error)), { prebuiltFile: rel });
		});
	const cleanup = async () => {
		for (const n of new Set([...names, ...job.prebuilt.rungs, AUDIO_RENDITION])) await rm(join(out, n), { recursive: true, force: true }).catch(() => undefined);
		await rm(join(out, 'master.m3u8'), { force: true }).catch(() => undefined);
	};
	try {
		// An encoder on an older ladder also sends 480p: left in staging, the other rungs still count
		const offered = offeredRungs(job.prebuilt.rungs, names);
		if (!offered) return { used: false, reason: 'rungs_mismatch' };
		const sharedAudio = job.prebuilt.rungs.includes(AUDIO_RENDITION);
		const allowed = [...names, ...(sharedAudio ? [AUDIO_RENDITION] : [])];
		/** One rendition's playlist and files into out/<name>, then its probe. Null when its playlist is missing. */
		const fetchOne = async (name) => {
			step = `${name}/index.m3u8`;
			const dir = join(out, name);
			await mkdir(dir, { recursive: true });
			if (!(await staged(`${name}/index.m3u8`, join(dir, 'index.m3u8')))) return null;
			const playlist = parseMediaPlaylist(await readFile(join(dir, 'index.m3u8'), 'utf8'), { byteRange: true });
			const sizes = {};
			let probed = null;
			if (playlist.ok) {
				const files = renditionFiles(playlist).filter((f) => stagedPathAllowed(`${name}/${f}`, allowed));
				for (let i = 0; i < files.length; i += UPLOAD_CONCURRENCY) {
					await Promise.all(
						files.slice(i, i + UPLOAD_CONCURRENCY).map(async (f) => {
							if (await staged(`${name}/${f}`, join(dir, f))) sizes[f] = (await stat(join(dir, f))).size;
						}),
					);
				}
				// Probed only when its files are there and its byte ranges are sound (verifyRenditions says which)
				step = `${name}: probe`;
				if (sizes[playlist.init] && sizes[playlist.segments[0].file] && !byteRangeProblem(playlist, sizes)) probed = await probeRendition(dir, playlist);
			}
			return { name, playlist, sizes, probe: probed };
		};
		// A creator's renditions are checked on the disk, with the MP4 beside them: known before they are fetched
		const need = await stagedBytes(sharedAudio ? [...offered, AUDIO_RENDITION] : offered, rungs, staged, out);
		const room = await roomOn(WORK, diskLimit);
		if (need > room) throw new Error(`too large for the disk: ${gigabytes(need)}, ${gigabytes(room)} is free`);
		const checks = [];
		for (const name of offered) {
			const c = await fetchOne(name);
			if (!c) {
				await cleanup();
				return { used: false, reason: 'file_missing', rung: name, at: `${name}/index.m3u8` };
			}
			checks.push(c);
		}
		let audio = null;
		if (sharedAudio) {
			audio = await fetchOne(AUDIO_RENDITION);
			if (!audio) {
				await cleanup();
				return { used: false, reason: 'file_missing', rung: AUDIO_RENDITION, at: `${AUDIO_RENDITION}/index.m3u8` };
			}
		}
		step = 'verify';
		const verdict = verifyRenditions({ ladder: rungs, source: info, rungs: checks, audio });
		if (!verdict.ok) {
			await cleanup();
			return { used: false, reason: verdict.reason, ...(verdict.rung ? { rung: verdict.rung } : {}) };
		}
		const all = audio ? [...checks, audio] : checks;
		// Our own media playlists replace the uploaded ones before anything reads them
		for (const c of all) await writeFile(join(out, c.name, 'index.m3u8'), mediaPlaylist(c.playlist));
		// Every segment of every rendition decodes end to end: any decoder error fails it
		for (const c of all) {
			step = `${c.name}: decode`;
			try {
				await run('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-i', join(out, c.name, 'index.m3u8'), '-f', 'null', '-']);
			} catch {
				await cleanup();
				return { used: false, reason: 'decode', rung: c.name };
			}
		}
		// Every rung shows and sounds like the source the server probed (review and stills then run
		// on the top rung, the one viewers get at full size)
		step = 'compare';
		const match = await compareRungs(src, Object.fromEntries(checks.map((c) => [c.name, join(out, c.name, 'index.m3u8')])), info, audio ? join(out, AUDIO_RENDITION, 'index.m3u8') : undefined);
		if (!match.ok) {
			await cleanup();
			return { used: false, reason: match.reason, rung: match.rung };
		}
		step = 'master';
		const top = rungs[rungs.length - 1].name;
		const master = checks.map((c) => {
			const r = rungs.find((x) => x.name === c.name);
			const rate = renditionBitrates(c.playlist, c.sizes);
			const codecs = [avcCodec(c.probe.video.profile, c.probe.video.level), ...(c.probe.audio ? ['mp4a.40.2'] : [])].join(',');
			return { name: c.name, width: r.width, height: r.height, bandwidth: rate.peak, average: rate.average, codecs };
		});
		if (audio) {
			const rate = renditionBitrates(audio.playlist, audio.sizes);
			await writeFile(join(out, 'master.m3u8'), sharedAudioMaster(master, { bandwidth: rate.peak, average: rate.average }));
		} else {
			await writeFile(join(out, 'master.m3u8'), masterPlaylist(master));
		}
		return { used: true, top: join(out, top, 'index.m3u8'), sharedAudio: !!audio };
	} catch (error) {
		await cleanup();
		return prebuiltError(error, step, [...names, AUDIO_RENDITION]);
	}
}


/** One rendition folder of the ready rendition (its playlist and every file it names) into `dir`. */
async function fetchFolder(folder, dir, how) {
	await mkdir(dir, { recursive: true });
	await fetchRendition(`${folder}/index.m3u8`, join(dir, 'index.m3u8'), how);
	const files = playlistFiles(await readFile(join(dir, 'index.m3u8'), 'utf8'));
	if (!files) throw Object.assign(new Error('bad_playlist'), { fatal: true });
	for (let i = 0; i < files.length; i += UPLOAD_CONCURRENCY) {
		await Promise.all(files.slice(i, i + UPLOAD_CONCURRENCY).map((f) => fetchRendition(`${folder}/${f}`, join(dir, f), how)));
	}
}

/** The playlists and file sizes of renditions that are one file each (rendition-input.mjs), or null: older ones are not. */
async function singleFiles(folders, how) {
	const playlists = {};
	const sizes = {};
	for (const folder of folders) {
		const file = join(WORK, 'playlist.m3u8');
		await fetchRendition(`${folder}/index.m3u8`, file, how);
		const text = await readFile(file, 'utf8');
		await rm(file);
		const files = playlistFiles(text);
		if (!files) throw Object.assign(new Error('bad_playlist'), { fatal: true });
		if (files.length !== 1) return null;
		const rel = `${folder}/${files[0]}`;
		playlists[`${folder}/index.m3u8`] = text;
		sizes[rel] = await retrying(`get ${rel}`, async () => {
			const res = await fetch(`http://rendition.internal/${rel}`, { headers: { range: 'bytes=0-0' } });
			await res.arrayBuffer().catch(() => undefined);
			if (res.status === 404) throw Object.assign(new Error(`rendition_missing ${rel}`), { fatal: true });
			const size = Number(/^bytes 0-0\/(\d+)$/.exec(res.headers.get('content-range') || '')?.[1]);
			if (!(size > 0)) throw new Error(`get ${rel} HTTP ${res.status}`);
			return size;
		}, 5, multipartBackoffMs, { stopOnFatal: true });
	}
	return { playlists, sizes };
}

/**
 * Remux-only job (the public MP4 backfill, #1182): the progressive MP4 of a rendition that is
 * already ready, from its own rung's files in R2 (and the shared audio rendition's, when the rungs
 * are video only). Same rung choice and same stream copy as a transcode (ladder.mjs), so no
 * encode. Returns the result's `mp4`.
 */
async function runRemux(job) {
	const out = join(WORK, 'remux');
	await rm(WORK, { recursive: true, force: true });
	const rung = mp4Rung(job.rungs);
	if (!rung) throw Object.assign(new Error('no_rung'), { fatal: true });
	await mkdir(out, { recursive: true });
	await fetchRendition('master.m3u8', join(out, 'master.m3u8'));
	// A rendition with video-only rungs gets its sound from the shared audio rendition
	const shared = hasSharedAudio(await readFile(join(out, 'master.m3u8'), 'utf8'));
	const folders = shared ? [rung.name, AUDIO_RENDITION] : [rung.name];
	const make = (from) => run('ffmpeg', mp4Args({ out, from, rung: rung.name, ...(shared ? { audio: AUDIO_RENDITION } : {}) }));
	const whole = await singleFiles(folders);
	if (whole) {
		// Read where it is: only the MP4 is on the disk
		mp4Fits(Object.values(whole.sizes).reduce((n, size) => n + size, 0), await roomOn(WORK, diskLimit));
		await readingRendition(whole, make);
	} else {
		for (const folder of folders) await fetchFolder(folder, join(out, folder));
		await make(out);
	}
	const bytes = await put(`${job.prefix}/${MP4_FILE}`, join(out, MP4_FILE), 'mp4.internal');
	await rm(WORK, { recursive: true, force: true });
	return { file: MP4_FILE, rung: rung.name, width: rung.width, height: rung.height, bytes };
}

/** ffmpeg that reads `pieces` from its standard input, as fast as it takes them. */
async function runFed(args, pieces) {
	const p = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
	let tail = '';
	p.stderr.on('data', (d) => { tail = (tail + d.toString()).slice(-4000); });
	const closed = new Promise((resolve, reject) => p.on('error', reject).on('close', (code, signal) => (code === 0 ? resolve() : reject(Object.assign(new Error(signal ? `ffmpeg killed by ${signal}` : `ffmpeg exited ${code}`), { stderrTail: tail.split('\n'), exitCode: code })))));
	// It may end before it has read all: how it ended is what counts
	p.stdin.on('error', () => undefined);
	closed.catch(() => undefined);
	for (const piece of pieces) if (!p.stdin.write(piece)) await Promise.race([new Promise((resolve) => p.stdin.once('drain', resolve)), closed]);
	p.stdin.end();
	await closed;
}

/**
 * The version of a ready rendition with only the women blurred (women.mjs): read from R2, written to a folder of its own there, its
 * playlists after what they name and the masters last. Its cover and preview are made from it, so they show no more than it does. Separate
 * sound tracks (`job.tracks`) are copied beside it; what goes wrong with them fails nothing. Returns what was written.
 */
async function runWomen(job) {
	const out = join(WORK, 'women');
	const from = join(WORK, 'from');
	await rm(WORK, { recursive: true, force: true });
	await mkdir(out, { recursive: true });
	await mkdir(from, { recursive: true });
	const places = await retrying('get places', async () => {
		const res = await fetch('http://places.internal/');
		if (res.status === 404) throw Object.assign(new Error('places_missing'), { fatal: true });
		if (!res.ok) throw new Error(`get places HTTP ${res.status}`);
		return res.json();
	}, 5, null, { stopOnFatal: true });
	const playlist = join(from, 'master.m3u8');
	// It is asked for again with the next try, when the rendition may lie elsewhere
	const once = { once: true };
	await fetchRendition('master.m3u8', playlist, once);
	const text = await readFile(playlist, 'utf8');
	const source = womenSource(text, hasSharedAudio(text));
	if (!source) throw Object.assign(new Error('no_rung'), { fatal: true });
	const folders = [...new Set([source.rung, source.audio].filter(Boolean))];
	const make = async (base) => {
		const input = `${base}/${source.rung}/index.m3u8`;
		const [picture] = JSON.parse(await run('ffprobe', ['-v', 'error', '-allowed_extensions', 'ALL', '-select_streams', 'v:0', '-show_entries', 'stream=start_time,has_b_frames', '-of', 'json', input])).streams;
		await runFed(
			womenArgs({ input, ...(source.audio ? { audio: `${base}/${source.audio}/index.m3u8` } : {}), out, source, start: Number(picture?.start_time) || 0, reorders: picture?.has_b_frames !== 0 }),
			masks(places, { size: maskSize(source), source, durationMs: job.durationSeconds * 1000 }),
		);
	};
	const whole = await singleFiles(folders, once);
	if (whole) await readingRendition(whole, make);
	else {
		for (const folder of folders) await fetchFolder(folder, join(from, folder), once);
		await make(from);
	}
	const stills = stillsArgs({ input: join(out, ladderFor(source).at(-1).name, STREAM_FILE), out, durationSeconds: job.durationSeconds });
	await stillWithFallbacks({ run, log, timeoutMs: STILL_TIMEOUT_MS }, stills.thumb, stills.thumbFallbacks);
	await stillWithFallbacks({ run, log, timeoutMs: STILL_TIMEOUT_MS }, stills.thumbSmall, stills.thumbSmallFallbacks);
	await run('ffmpeg', stills.preview).catch((error) => log('preview skipped', { error: String(error.message) }));
	const master = join(out, 'master.m3u8');
	const published = publishedMaster(await readFile(master, 'utf8'), { hasAudio: !!source.audio });
	await writeFile(master, published);
	// A silent video has no track of its own to offer
	const tracks = (job.tracks ?? []).filter((t) => t.id !== ORIGINAL_TRACK || source.audio);
	let audio = false;
	if (tracks.length) {
		try {
			for (const { id } of tracks) if (id !== ORIGINAL_TRACK) await fetchFolder(`a/${id}`, join(out, 'a', id), once);
			await writeFile(join(out, WOMEN_AUDIO_MASTER), womenAudioMaster(published, tracks));
			audio = true;
		} catch (error) {
			log('blurred version without its separate sound tracks', { jobId: job.jobId, error: String(error?.message || error) });
			await rm(join(out, 'a'), { recursive: true, force: true });
			await rm(join(out, WOMEN_AUDIO_MASTER), { force: true });
		}
	}
	const last = (file) => (!file.includes('/') && file.endsWith('.m3u8') ? 2 : file.endsWith('.m3u8') ? 1 : 0);
	const files = (await walk(out)).map((file) => relative(out, file)).sort((a, b) => last(a) - last(b));
	let bytes = 0;
	for (const file of files) bytes += await put(`${job.prefix}/${file}`, join(out, file));
	await rm(WORK, { recursive: true, force: true });
	return { bytes, objects: files.length, audio };
}

async function runJob(job) {
	let remote;
	const over = new globalThis.AbortController();
	try {
		return await runTranscode(job, async () => {
			const original = await largeOriginal();
			if (!original) return null;
			const retryBackoffMs = process.env.TRANSCODER_ORIGINAL_BACKOFF_MS ? Number(process.env.TRANSCODER_ORIGINAL_BACKOFF_MS) : undefined;
			remote = await openOriginalInput(original, retryBackoffMs !== undefined ? { backoffMs: retryBackoffMs } : undefined);
			return { ...original, url: remote.url, hadReadError: remote.hadReadError, signal: over.signal };
		});
	} catch (error) {
		// Refused for good: what the file is goes with it (reportFailure), so it is read to its end
		if (error?.fatal) await sourceReading?.catch(() => undefined);
		throw error;
	} finally {
		over.abort();
		remote?.close();
	}
}

/** Tests use short windows (windows.mjs has the lengths) */
const windowLimits = {
	...(process.env.TRANSCODER_WINDOW_SECONDS ? { windowSeconds: Number(process.env.TRANSCODER_WINDOW_SECONDS) } : {}),
	...(process.env.TRANSCODER_WINDOWED_FROM ? { from: Number(process.env.TRANSCODER_WINDOWED_FROM) } : {}),
};

/** Tests hear from the split sooner (split-encode.mjs has the time) */
const splitTickMs = Number(process.env.TRANSCODER_SPLIT_TICK_MS) || 0;

/** Three tries: what is not saved or read back is encoded again, so nothing waits long for it. Tests skip the waits */
const savedTries = { tries: 3, backoffMs: process.env.TRANSCODER_WORK_BACKOFF_MS ? Number(process.env.TRANSCODER_WORK_BACKOFF_MS) : null };

/** This job's finished work in R2 (work.internal). Reading it never fails the job: what cannot be read is done again. */
const savedWork = {
	async json(name) {
		try {
			return await retrying(`saved ${name}`, async () => {
				const res = await fetch(`http://work.internal/${name}`);
				if (res.status === 404) {
					await res.body?.cancel();
					return null;
				}
				if (!res.ok) throw new Error(`saved ${name} HTTP ${res.status}`);
				return res.json();
			}, savedTries.tries, savedTries.backoffMs);
		} catch {
			return null;
		}
	},
	async fetch(name, dest) {
		try {
			return await retrying(`saved ${name}`, async () => {
				const res = await fetch(`http://work.internal/${name}`);
				if (res.status === 404) {
					await res.body?.cancel();
					return false;
				}
				if (!res.ok || !res.body) throw new Error(`saved ${name} HTTP ${res.status}`);
				await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
				return true;
			}, savedTries.tries, savedTries.backoffMs);
		} catch {
			return false;
		}
	},
	save: (name, file) => put(name, file, 'work.internal', savedTries),
	async saveJson(name, value) {
		const file = join(WORK, name);
		await writeFile(file, JSON.stringify(value));
		await put(name, file, 'work.internal', savedTries);
		await rm(file, { force: true });
	},
};

/**
 * A helper of a long encode (split-encode.mjs): the windows the job's Durable Object gives it, encoded exactly as
 * the job's own container would. `job.spec` is what that container said of the encode; the key made from it here
 * must be the job's, or this container has another FFmpeg or another version of this code (a release is under way).
 */
async function runHelp({ key, spec }) {
	const { source, sourceId, rungs, limits } = spec;
	const dir = join(WORK, 'windows');
	await rm(WORK, { recursive: true, force: true });
	await mkdir(dir, { recursive: true });
	const info = { ...spec.info };
	if (info.plan?.kind === 'hlg' || info.plan?.kind === 'pq') {
		info.cube = join(WORK, `${info.plan.kind}.cube`);
		await writeFile(info.cube, cubeText(info.plan.kind));
	}
	const windows = encodeWindows(info, limits);
	const encoder = (await run('ffmpeg', ['-hide_banner', '-version'])).split('\n')[0];
	if (!windows || encodeKey({ rungs, info, windows, source: sourceId, encoder }) !== key) throw new Error('this container would encode it differently');
	const backoffMs = process.env.TRANSCODER_ORIGINAL_BACKOFF_MS ? Number(process.env.TRANSCODER_ORIGINAL_BACKOFF_MS) : undefined;
	const input = await openOriginalInput(source, backoffMs !== undefined ? { backoffMs } : undefined);
	try {
		return await helpEncode({
			input: input.url, dir, rungs, info, windows, key, work: savedWork, run, log,
			split: splitTable((what, fn) => retrying(what, fn, 3, savedTries.backoffMs, { stopOnFatal: true })),
			stopping: () => draining,
			checkInput: () => { if (input.hadReadError()) throw new Error(`source_read_failed: ${errorReason(input.hadReadError())}`); },
			...(splitTickMs ? { tickMs: splitTickMs } : {}),
		});
	} finally {
		input.close();
		await rm(WORK, { recursive: true, force: true }).catch(() => undefined);
	}
}

/** Throws when a file of about `bytes` has no room beside what is there. */
function mp4Fits(bytes, room) {
	if (bytes * 1.02 > room) throw Object.assign(new Error(`mp4_too_large: it needs ${gigabytes(bytes * 1.02)} of disk and ${gigabytes(room)} is free`), { fatal: true });
}

/** `use(base)` with a rendition in R2 as FFmpeg's input. What could not be read is an error, never a short file. */
async function readingRendition(rendition, use) {
	const input = await openRendition({ ...rendition, backoffMs: multipartBackoffMs });
	try {
		const result = await use(input.url).catch((error) => { throw input.hadReadError() ?? error; });
		if (input.hadReadError()) throw input.hadReadError();
		return result;
	} catch (error) {
		if (error === input.hadReadError()) throw new Error(`rendition_read_failed: ${errorReason(error)}`);
		throw error;
	} finally {
		input.close();
	}
}

async function runTranscode(job, openRemote) {
	const t0 = Date.now();
	const localSource = join(WORK, 'source');
	const out = join(WORK, 'out');
	await rm(WORK, { recursive: true, force: true });
	await mkdir(out, { recursive: true });

	current.status = 'downloading';
	setStage('fetch_source');
	const reader = new SourceFacts();
	const remote = await openRemote();
	const src = remote?.url ?? localSource;
	let sourceBytes;
	if (remote) {
		sourceFile = remote.file ?? 'original';
		sourceBytes = remote.size;
		// The same upload was read through by an earlier attempt: tens of gigabytes not read again
		const known = await savedWork.json('source.json');
		if (known && known.size === remote.size && known.uploadId === remote.uploadId && known.facts?.sha256) {
			sourceFacts = known.facts;
			sourceBytesSoFar = remote.size;
		} else {
			sourceReading = (async () => {
				for await (const bytes of originalBytes(remote, 0, remote.size - 1, { signal: remote.signal })) {
					reader.update(bytes);
					sourceBytesSoFar += bytes.byteLength;
				}
				sourceFacts = { ...reader.finish(sourceBytes), ...probedStreams };
				await savedWork.saveJson('source.json', { size: remote.size, uploadId: remote.uploadId, facts: sourceFacts }).catch((error) => log('could not save the source facts', { error: errorReason(error) }));
			})();
			sourceReading = sourceReading.catch((error) => { throw Object.assign(new Error(`source_read_failed: ${errorReason(error)}`), { sourceRead: true }); });
			// Awaited below at the latest; until then a failure of it is not an unhandled one
			sourceReading.catch(() => undefined);
			// Tens of gigabytes take minutes to read through. The encode does not wait for that when this very upload
			// is what every read asks for (`uploadId`), unless what it must hash to is known: then it is checked first
			if (job.sha256 || !remote.uploadId) await sourceReading;
		}
	} else {
		sourceBytes = await download(src, undefined, reader, { room: await roomOn(WORK, diskLimit) });
		sourceFacts = reader.finish(sourceBytes);
	}
	if (job.sha256 && sourceChanged(job.sha256, sourceFile, sourceFacts.sha256)) throw Object.assign(new Error('source_changed'), { fatal: true });
	/** What is encoded: the pinned upload, else the file by its hash */
	const sourceId = remote?.uploadId ? `${remote.uploadId}/${remote.size}` : sourceFacts.sha256;
	const tDownload = Date.now();
	setStage('probe');
	const info = await probe(src, { remoteReadFailed: remote?.hadReadError });
	// Longer than the uploader's plan allows (#1429): refused before anything is encoded
	if (tooLong(info.durationSeconds, job.maxDurationSeconds)) throw Object.assign(new Error(`too_long: ${Math.round(info.durationSeconds)} s, the plan allows ${job.maxDurationSeconds} s`), { fatal: true });
	const rungs = ladderFor(info);
	log('probed', { info, rungs: rungs.map((r) => r.name) });
	// Everything published is SDR BT.709 (colour.mjs); a source we cannot show right is refused, not published wrong
	const plan = colourPlan(info.colour);
	if (plan.kind === 'unsupported') throw Object.assign(new Error(plan.reason), { fatal: true });
	info.plan = plan;
	if (plan.kind === 'hlg' || plan.kind === 'pq') {
		info.cube = join(WORK, `${plan.kind}.cube`);
		await writeFile(info.cube, cubeText(plan.kind));
	}
	await event({ type: 'started', jobId: job.jobId, rungs: rungs.map((r) => r.name), source: info });

	tracker = new RungTracker(rungs);
	const progressEvent = () => event({ type: 'progress', jobId: job.jobId, progress: current.progress, ...savedState(), rungs: tracker.snapshot() });
	// D11: the creator's own renditions, used only when they pass every check
	let prebuilt;
	if (job.prebuilt) {
		setStage('verify_prebuilt', job.prebuilt.rungs?.join(','));
		prebuilt = await usePrebuilt(job, src, info, rungs, out);
		log('prebuilt', prebuilt);
	}
	// The output is uploaded as it is written (disk.mjs): `uploaded` is what is in R2 before the upload stage
	let rolling = false;
	const uploads = new Map();
	const uploaded = {};
	if (!prebuilt?.used) {
		current.status = 'transcoding';
		setStage('encode', rungs.map((r) => r.name).join(','));
		const checkInput = () => {
			const error = remote?.hadReadError();
			if (error) throw Object.assign(new Error(`source_read_failed: ${errorReason(error)}`), { sourceRead: true });
		};
		const encoded = (seconds, saved = 0) => {
			if (!(info.durationSeconds > 0)) return;
			// Never backward: a window that is encoded again was counted already
			current.progress = Math.max(current.progress ?? 0, Math.min(0.99, seconds / info.durationSeconds));
			tracker.setAll('encoding', current.progress);
			// Newly saved work is told at once: it decides what a stop costs the job (jobs.ts savedMore)
			const more = saved > (current.saved ?? 0);
			current.saved = saved || current.saved;
			if (tracker.due(Date.now()) || more) void progressEvent();
		};
		// Every pass encodes every rung: all 'encoding' with the shared %
		tracker.setAll('encoding', 0);
		if (tracker.due(Date.now())) await progressEvent();
		// One file per rendition whatever the length: a file above one R2 PUT goes up in parts (multipart.mjs)
		rolling = outputRolls(info, rungs, await roomOn(WORK, diskLimit), { ...windowLimits, review: !!job.review });
		log('packaging', { durationSeconds: info.durationSeconds, rolling });
		// The job's last attempt does not depend on the windows: it is the encode every video had before them
		if (job.onePass) log('one pass', { reason: 'the last attempt' });
		let windows = job.onePass ? null : await windowsFor(src, info, { run, log, limits: windowLimits });
		checkInput();
		const uploadOf = (rendition) => {
			const upload = rollingUpload(job.prefix, rendition);
			uploads.set(rendition, upload);
			return upload;
		};
		const encode = async () => {
			if (windows) {
				let key;
				try {
					const encoder = (await run('ffmpeg', ['-hide_banner', '-version'])).split('\n')[0];
					key = encodeKey({ rungs, info, windows, source: sourceId, encoder });
					const refused = await savedWork.json('one-pass.json');
					if (refused?.key === key) throw new Error(`an earlier attempt: ${refused.reason}`);
					const inWindows = (o) => encodeInWindows({ input: src, out, dir: join(WORK, 'windows'), rungs, info, key, windows, work: savedWork, run, log, checkInput, stopping: () => draining, onProgress: encoded, ...(rolling ? { uploadOf } : {}), ...o });
					const source = job.split ? remote ?? await keptOriginal() : null;
					if (!source) return await inWindows();
					try {
						// What a helper needs to encode the same windows with the same arguments (runHelp)
						const spec = { source: { size: source.size, ...(source.uploadId ? { uploadId: source.uploadId } : {}), ...(source.file ? { file: source.file } : {}) }, sourceId, rungs, info: { ...info, cube: undefined }, limits: windowLimits };
						return await inWindows({ split: splitTable((what, fn) => retrying(what, fn, 3, savedTries.backoffMs, { stopOnFatal: true })), spec, ...(splitTickMs ? { tickMs: splitTickMs } : {}) });
					} catch (error) {
						if (!onePassInstead(error)) throw error;
						// A fault of the split, or of joining: from here on this container works alone, from what is saved
						log('one container', { reason: errorReason(error) });
						if (draining) throw drained();
						await startOver();
						await mkdir(out, { recursive: true });
						return await inWindows({ everySaved: true });
					}
				} catch (error) {
					if (!onePassInstead(error)) throw error;
					const reason = errorReason(error);
					log('one pass', { reason });
					windows = null;
					// What was saved is of no use now: a stop from here on is a stop without progress, and the one pass
					// has the whole of an attempt's time (jobs.ts notePassState)
					current.onePass = true;
					current.saved = 0;
					if (key) await savedWork.saveJson('one-pass.json', { key, reason }).catch((e) => log('could not save the reason', { error: errorReason(e) }));
					await progressEvent();
					if (draining) throw drained();
					await startOver();
				}
			}
			for (const r of rungs) await mkdir(join(out, r.name), { recursive: true });
			if (info.hasAudio) await mkdir(join(out, AUDIO_RENDITION), { recursive: true });
			const onePass = async (o = {}) => {
				await run('ffmpeg', ffmpegArgs({ input: src, out, rungs, hasAudio: info.hasAudio, fps: info.fps, plan: info.plan, cube: info.cube, segments: rolling }), (line) => {
					const s = progressSeconds(line);
					if (s !== null) encoded(s);
				}, undefined, o.signal, o.onSpawn);
				// A source that could not be read looks to FFmpeg like one that ended
				checkInput();
			};
			if (rolling) await rollingPass({ out, renditions: [...rungs.map((r) => r.name), ...(info.hasAudio ? [AUDIO_RENDITION] : [])], uploadOf, encode: onePass, log });
			else await onePass();
			// Our own master over FFmpeg's: rungs only, each with the shared audio group
			const master = join(out, 'master.m3u8');
			await writeFile(master, publishedMaster(await readFile(master, 'utf8'), { hasAudio: info.hasAudio }));
		};
		/** What was written and uploaded so far is not used. */
		const startOver = async () => {
			await rm(out, { recursive: true, force: true });
			uploads.clear();
			multipartState = null;
		};
		try {
			await encode();
		} catch (error) {
			// The output was to fit and did not (a source longer than it says): from now on none of it stays here
			if (rolling || !diskFull(error)) throw error;
			if (draining) throw drained();
			log('the output does not fit the disk: it is uploaded as it is encoded');
			rolling = true;
			await startOver();
			await encode();
		}
		for (const [rendition, upload] of uploads) uploaded[`${rendition}/${STREAM_FILE}`] = upload.bytes;
	}
	/** `use(base)`: the rendition as an input, from the disk or, when it is uploaded already, from there. */
	const withRendition = async (use) => {
		if (!rolling) return use(out);
		const playlists = {};
		for (const rendition of uploads.keys()) playlists[`${rendition}/index.m3u8`] = await readFile(join(out, rendition, 'index.m3u8'), 'utf8');
		return readingRendition({ playlists, sizes: uploaded }, use);
	};
	// The server's own encode has video-only rungs and one shared audio rendition; so do a creator's
	// pre-encoded renditions in that layout, while older ones carry their audio inside every rung
	const sharedAudio = prebuilt?.used ? prebuilt.sharedAudio : info.hasAudio;
	// Stills and review come from what viewers will get: the creator's top rung when it is used
	const published = prebuilt?.used ? prebuilt.top : src;
	// The creator's rung is SDR already; the source needs its plan
	const shown = prebuilt?.used ? { ...info, plan: undefined, cube: undefined } : info;
	setStage('stills');
	const stills = stillsArgs({ input: published, out, durationSeconds: info.durationSeconds, plan: shown.plan, cube: shown.cube });
	// Each attempt is bounded: a poster is a few seconds of decoding, so a minute means a stuck input
	const still = { run, log, timeoutMs: STILL_TIMEOUT_MS };
	await stillWithFallbacks(still, stills.thumb, stills.thumbFallbacks);
	await stillWithFallbacks(still, stills.thumbSmall, stills.thumbSmallFallbacks);
	let thumbnailChoices;
	try {
		thumbnailChoices = await withRendition((base) => writeThumbnailChoices({
			input: `${base}/${rungs[0].name}/index.m3u8`, out, durationSeconds: info.durationSeconds, run,
		}));
	} catch (error) {
		log('thumbnail choices skipped', { error: String(error.message) });
	}
	let preview;
	try {
		await run('ffmpeg', stills.preview);
		preview = 'preview.webp';
	} catch (error) {
		log('preview skipped', { error: String(error.message) }); // optional: never fails the job
	}
	// Review media from the published content (our rendition, or the creator's top rung), before the
	// source is deleted (only when the job asks for it)
	// (a creator's video-only rungs have their sound in the shared audio rendition)
	const reviewMedia = async () => {
		if (!prebuilt?.used) {
			// What viewers get, and small: the original of a long video would be read and decoded a second time, a
			// quarter of the work of the encode. The original is still there when this does not work
			const from = reviewRung(rungs);
			const made = await withRendition((base) => extractReview(job, `${base}/${from.name}/index.m3u8`, { ...info, plan: undefined, cube: undefined }, `${base}/${AUDIO_RENDITION}/index.m3u8`))
				.catch((error) => { log('review media from the rendition failed', { error: errorReason(error) }); });
			if (made && !made.failed) return made;
		}
		return extractReview(job, published, shown, prebuilt?.used && sharedAudio ? join(out, AUDIO_RENDITION, 'index.m3u8') : published);
	};
	const review = job.review && job.reviewPrefix ? await reviewMedia() : undefined;
	// Read to its end before anything is published
	await sourceReading;
	await rm(localSource, { force: true });
	// One progressive MP4 (D-SEO-11): a remux of one rung (mp4Rung) with its sound, never a second
	// encode. Optional: a failure leaves the video without it and never fails the job. After the source
	// is gone: for a long video it is the largest file there is
	let mp4;
	const mp4From = mp4Rung(rungs);
	if (mp4From) {
		try {
			let from = 0;
			for (const rendition of [mp4From.name, ...(sharedAudio ? [AUDIO_RENDITION] : [])]) from += uploaded[`${rendition}/${STREAM_FILE}`] ?? await folderBytes(join(out, rendition));
			mp4Fits(from, await roomOn(WORK, diskLimit));
			await withRendition((base) => run('ffmpeg', mp4Args({ out, from: base, rung: mp4From.name, ...(sharedAudio ? { audio: AUDIO_RENDITION } : {}) })));
			mp4 = { file: MP4_FILE, rung: mp4From.name, width: mp4From.width, height: mp4From.height, bytes: (await stat(join(out, MP4_FILE))).size };
		} catch (error) {
			log('mp4 skipped', { error: String(error.message) });
			await rm(join(out, MP4_FILE), { force: true });
		}
	}
	const tTranscode = Date.now();

	current.status = 'uploading';
	setStage('upload');
	const files = await walk(out);
	if (!files.some((f) => relative(out, f) === 'master.m3u8')) throw new Error('ffmpeg wrote no master playlist');
	// Encoded: every rung waits to upload, then goes up one at a time, lowest first.
	// Stills first, each rung's segments before its playlist, the master last (uploadPlan).
	tracker.setAll('pending');
	let bytes = await uploadByPlan({
		plan: uploadPlan(files.map((f) => relative(out, f)), rungs),
		put: (rel) => put(`${job.prefix}/${rel}`, join(out, rel)),
		size: async (rel) => (await stat(join(out, rel))).size,
		tracker,
		emit: progressEvent,
		concurrency: UPLOAD_CONCURRENCY,
	});

	for (const n of Object.values(uploaded)) bytes += n;
	const rungStats = [];
	for (const r of rungs) {
		const rf = files.filter((f) => relative(out, f).startsWith(`${r.name}/`));
		let rb = uploaded[`${r.name}/${STREAM_FILE}`] ?? 0;
		for (const f of rf) rb += (await stat(f)).size;
		const segments = segmentCount(await readFile(join(out, r.name, 'index.m3u8'), 'utf8').catch(() => ''));
		rungStats.push({ ...r, bytes: rb, segments, bandwidth: bandwidthOf(rb, info.durationSeconds) });
	}
	const tUpload = Date.now();
	const result = {
		rungs: rungStats.map((r) => ({ name: r.name, width: r.width, height: r.height, maxrate: r.maxrate, bandwidth: r.bandwidth, bytes: r.bytes, segments: r.segments })),
		objects: files.length + uploads.size,
		bytes: 0,
		durationSeconds: info.durationSeconds,
		source: { width: info.width, height: info.height, durationSeconds: info.durationSeconds, bytes: sourceBytes, codec: info.codec, hasAudio: info.hasAudio, colour: { kind: info.plan.kind, ...(info.colour.transfer ? { transfer: info.colour.transfer } : {}), ...(info.colour.primaries ? { primaries: info.colour.primaries } : {}), ...(info.colour.matrix ? { matrix: info.colour.matrix } : {}) }, ...(sourceFile ? { file: sourceFile } : {}) },
		timings: { downloadMs: tDownload - t0, transcodeMs: tTranscode - tDownload, uploadMs: tUpload - tTranscode, totalMs: tUpload - t0 },
		thumbnail: 'thumb.jpg',
		...(thumbnailChoices ? { thumbnailChoices } : {}),
		...(preview ? { preview } : {}),
		...(mp4 ? { mp4 } : {}),
		...(review ? { review } : {}),
		...(prebuilt ? { prebuilt: { used: prebuilt.used, ...(prebuilt.reason ? { reason: prebuilt.reason } : {}), ...(prebuilt.rung ? { rung: prebuilt.rung } : {}), ...(prebuilt.detail ? { detail: prebuilt.detail } : {}), ...(prebuilt.at ? { at: prebuilt.at } : {}) } } : {}),
	};
	result.bytes = bytes;
	await rm(WORK, { recursive: true, force: true });
	return result;
}

/** The blurred version this container makes or made */
let women = null;
const SAFE_JOB = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_VIDEO = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_TRACK = /^(orig|t[a-z0-9]{6,24})$/;

/** One side job at a time, never beside a transcode. */
function busy() {
	return reviewing || (current && ['starting', 'downloading', 'transcoding', 'uploading'].includes(current.status));
}

/**
 * One audio track (MA5): the uploaded file (audioin.internal) or a stream of the video's own file
 * (source.internal), padded or cut to the video's length, AAC 128k stereo → track.m4a in the
 * originals bucket; with review on, 16 kHz chunks and a manifest (no frames) under reviewPrefix.
 */
async function runAudioTrack(job) {
	const t0 = Date.now();
	const dir = join(WORK, 'audio-track');
	await rm(dir, { recursive: true, force: true });
	await mkdir(join(dir, 'review'), { recursive: true });
	const src = join(dir, 'source');
	await download(src, job.input);
	const meta = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', src]));
	const streams = audioStreams(meta);
	const stream = job.input === 'http://audioin.internal/src' ? 0 : job.stream;
	if (!streams.some((s) => s.index === stream)) throw Object.assign(new Error(streams.length ? 'stream_missing' : 'no_audio'), { fatal: true });
	const file = join(dir, TRACK_FILE);
	await run('ffmpeg', normaliseArgs({ input: src, out: file, stream, durationSeconds: job.durationSeconds }));
	await rm(src, { force: true });
	await put(job.out, file, 'audioout.internal');
	let reviewManifestKey;
	if (job.reviewPrefix) {
		await run('ffmpeg', audioArgs({ input: file, out: join(dir, 'review') }));
		const files = (await readdir(join(dir, 'review'))).filter((f) => f.endsWith('.mp3')).sort();
		for (const name of files) await put(`${job.reviewPrefix}audio/${name}`, join(dir, 'review', name), 'review.internal');
		const manifest = manifestFor({ videoId: job.videoId, rev: `audio-${job.trackId}`, prefix: job.reviewPrefix, durationSeconds: job.durationSeconds, frames: [], audioCount: files.length, capped: false, now: new Date().toISOString() });
		await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
		await put(`${job.reviewPrefix}manifest.json`, join(dir, 'manifest.json'), 'review.internal');
		reviewManifestKey = `${job.reviewPrefix}manifest.json`;
	}
	log('audio track', { jobId: job.jobId, trackId: job.trackId, ms: Date.now() - t0 });
	return { durationSeconds: job.durationSeconds, ...(reviewManifestKey ? { reviewManifestKey } : {}) };
}

/**
 * Whether a package folder is complete (its playlist goes up last). pkg.internal takes the full
 * object key (<prefix>/a/…), the same key its PUTs use; a bare `a/…` is outside the job (403).
 */
async function pkgHas(prefix, rel) {
	const res = await fetch(`http://pkg.internal/${prefix}/${rel}`, { method: 'GET', headers: { range: 'bytes=0-0' } });
	await res.arrayBuffer().catch(() => undefined);
	if (res.status === 404) return false;
	if (!res.ok) throw new Error(`pkg ${rel} HTTP ${res.status}`);
	return true;
}

async function putFolder(local, remote) {
	const order = folderUploadOrder(await readdir(local));
	const media = order.filter((f) => f !== 'index.m3u8');
	for (let i = 0; i < media.length; i += UPLOAD_CONCURRENCY) {
		await Promise.all(media.slice(i, i + UPLOAD_CONCURRENCY).map((f) => put(`${remote}/${f}`, join(local, f), 'pkg.internal')));
	}
	if (order.includes('index.m3u8')) await put(`${remote}/index.m3u8`, join(local, 'index.m3u8'), 'pkg.internal');
}

async function hasAudioStream(file) {
	const meta = JSON.parse(await run('ffprobe', ['-v', 'error', '-allowed_extensions', 'ALL', '-print_format', 'json', '-show_streams', file]));
	return (meta.streams || []).some((s) => s.codec_type === 'audio');
}

/**
 * The demuxed package (MA2/MA3) of the ready rendition at job.prefix: each rung split into a
 * video-only copy (once; reused by later builds), the original audio from the top rung, each
 * extra track from its track.m4a, then master_a<version>.m3u8 last. Stream copy only. A rendition
 * whose rungs are video only already (shared audio) is not split: its audio rendition is copied
 * to a/orig and the package master points at the rungs themselves.
 * Returns { master, trackIds } (the original is left out when the video has no sound).
 */
async function runAudioPackage(job) {
	const dir = join(WORK, 'audio-package');
	await rm(dir, { recursive: true, force: true });
	await mkdir(dir, { recursive: true });
	await fetchRendition('master.m3u8', join(dir, 'master.m3u8'));
	const masterText = await readFile(join(dir, 'master.m3u8'), 'utf8');
	const variants = masterVariants(masterText);
	if (!variants.length) throw Object.assign(new Error('bad_master'), { fatal: true });
	const shared = hasSharedAudio(masterText);
	const top = variants.reduce((a, b) => ((Number(b.attrs.BANDWIDTH) || 0) > (Number(a.attrs.BANDWIDTH) || 0) ? b : a));
	let origReady = await pkgHas(job.prefix, 'a/orig/index.m3u8');
	let origSilent = false;
	if (shared && !origReady) {
		// Video-only rungs and a shared audio rendition: nothing to split. The original audio is that
		// rendition, copied as is to a/orig (where every package keeps it and listen mode finds it)
		const audioDir = join(dir, 'in', AUDIO_RENDITION);
		await fetchFolder(AUDIO_RENDITION, audioDir);
		await putFolder(audioDir, `${job.prefix}/a/orig`);
		await rm(audioDir, { recursive: true, force: true });
		origReady = true;
	}
	// Older renditions carry the audio in every rung: the top rung first, it also gives the original audio
	for (const v of shared ? [] : [top, ...variants.filter((x) => x !== top)]) {
		const wantAudio = v === top && !origReady;
		if (!wantAudio && (await pkgHas(job.prefix, `a/v/${v.rung}/index.m3u8`))) continue;
		const rungDir = join(dir, 'in', v.rung);
		await mkdir(rungDir, { recursive: true });
		await fetchRendition(`${v.rung}/index.m3u8`, join(rungDir, 'index.m3u8'));
		const files = playlistFiles(await readFile(join(rungDir, 'index.m3u8'), 'utf8'));
		if (!files) throw Object.assign(new Error('bad_playlist'), { fatal: true });
		for (let i = 0; i < files.length; i += UPLOAD_CONCURRENCY) {
			await Promise.all(files.slice(i, i + UPLOAD_CONCURRENCY).map((f) => fetchRendition(`${v.rung}/${f}`, join(rungDir, f))));
		}
		const input = join(rungDir, 'index.m3u8');
		const audio = wantAudio && (await hasAudioStream(input));
		if (wantAudio && !audio) origSilent = true;
		const videoDir = join(dir, 'out', 'v', v.rung);
		const audioDir = join(dir, 'out', 'orig');
		await mkdir(videoDir, { recursive: true });
		if (audio) await mkdir(audioDir, { recursive: true });
		await run('ffmpeg', splitRungArgs({ input, videoDir, ...(audio ? { audioDir } : {}) }));
		await putFolder(videoDir, `${job.prefix}/a/v/${v.rung}`);
		if (audio) {
			await putFolder(audioDir, `${job.prefix}/a/orig`);
			origReady = true;
		}
		await rm(join(dir, 'in', v.rung), { recursive: true, force: true });
		await rm(join(dir, 'out'), { recursive: true, force: true });
	}
	for (const t of job.tracks) {
		if (t.id === 'orig' || (await pkgHas(job.prefix, `a/${t.id}/index.m3u8`))) continue;
		const src = join(dir, `${t.id}.m4a`);
		await retrying(`track ${t.id}`, async () => {
			const res = await fetch(`http://trackin.internal/${t.id}`);
			if (res.status === 404) throw Object.assign(new Error(`track_missing ${t.id}`), { fatal: true });
			if (!res.ok) throw new Error(`track ${t.id} HTTP ${res.status}`);
			await writeFile(src, Buffer.from(await res.arrayBuffer()));
		});
		const out = join(dir, 'out', t.id);
		await mkdir(out, { recursive: true });
		await run('ffmpeg', trackHlsArgs({ input: src, dir: out }));
		await putFolder(out, `${job.prefix}/a/${t.id}`);
		await rm(src, { force: true });
		await rm(out, { recursive: true, force: true });
	}
	const tracks = job.tracks.filter((t) => t.id !== 'orig' || (origReady && !origSilent));
	if (!tracks.length) throw Object.assign(new Error('no_tracks'), { fatal: true });
	const master = `master_a${job.version}.m3u8`;
	await writeFile(join(dir, master), packageMaster({ variants, tracks, ...(shared ? { shared: true } : {}) }));
	await put(`${job.prefix}/${master}`, join(dir, master), 'pkg.internal');
	return { master, trackIds: tracks.map((t) => t.id) };
}

/** The Worker can recover the terminal event or the last diagnostic snapshot from /status. */
function publicState(c) {
	return { jobId: c.jobId, status: c.status, progress: c.progress, startedAt: c.startedAt, ...(c.result ? { result: c.result } : {}) };
}

let studioExport;
async function runStudioExport(spec, keepOriginal) {
	const dir = join(WORK, 'studio-export');
	await rm(dir, { recursive: true, force: true });
	await mkdir(dir, { recursive: true });
	let remote;
	try {
		const source = join(dir, 'source');
		const logoPath = spec.decor.logo ? join(dir, 'logo-source') : undefined;
		const output = join(dir, 'export.mp4');
		const referenced = new Set(spec.clips?.map(({ source: index }) => index) ?? [0]);
		let main = source;
		if (spec.reframe && !keepOriginal && referenced.has(0)) {
			// A Short from a long video (AUN-SHORTS-EXTRACT SE2): FFmpeg seeks into the source by range instead of
			// downloading all of it. A kept original goes through the pinned loopback reader (original-input.mjs)
			const original = await keptOriginal();
			if (original) {
				const retryBackoffMs = process.env.TRANSCODER_ORIGINAL_BACKOFF_MS ? Number(process.env.TRANSCODER_ORIGINAL_BACKOFF_MS) : undefined;
				remote = await openOriginalInput(original, retryBackoffMs !== undefined ? { backoffMs: retryBackoffMs } : undefined);
				main = remote.url;
			} else {
				main = 'http://source.internal/src';
			}
		} else if (keepOriginal || referenced.has(0)) {
			await download(source);
		}
		if (keepOriginal) await put('original', source, 'studio.internal');
		if (logoPath) await download(logoPath, 'http://studio.internal/logo');
		const inputs = [main];
		for (const index of referenced) {
			if (index === 0) continue;
			const path = join(dir, `source-${index}`);
			await download(path, `http://studio.internal/sources/${index}`);
			inputs[index] = path;
		}
		await renderStudioTitles(run, spec, { dir, source: main, inputs, logoPath, output });
		const readError = remote?.hadReadError();
		if (readError) throw new Error(`source_read_failed: ${errorReason(readError)}`);
		await put('video.mp4', output, 'studio.internal');
	} finally {
		remote?.close();
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

/** POST requests not answered yet: every job but a transcode and a Studio export runs inside one. */
let answering = 0;
/**
 * The platform asked the container to stop (SIGTERM: a release with a new image, or our own stop() after
 * the work). It kills the container 15 minutes later, so what can end by then does: a windowed encode
 * stops after the window it is in, with everything saved; anything else runs to its end.
 */
let draining = false;
const DRAIN_LIMIT_MS = Number(process.env.TRANSCODER_DRAIN_LIMIT_MS) || 14 * 60_000;
const transcoding = () => !!current && ['starting', 'downloading', 'transcoding', 'uploading'].includes(current.status);

async function drain() {
	if (draining) return;
	draining = true;
	// The blurred version: also until the Worker heard how it ended, as it asks for that
	const working = () => transcoding() || !!current?.reporting || answering > 0 || studioExport?.status === 'running' || (!!women && !women.heard);
	if (working()) log('stopping: finishing the work in hand', { status: current?.status });
	const until = Date.now() + DRAIN_LIMIT_MS;
	while (working() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 250));
	// Out of time: the Worker hears it now and not from a container that is gone
	if (transcoding() && !current.helps) await reportFailure(current.jobId, Object.assign(new Error('container_restarted'), { stopReason: 'the platform is replacing the container and the work did not end in time' }));
	log('stopped');
	process.exit(143);
}

/** What the Worker must know of the windows: how many are saved, or that the encode went on as one pass. */
const savedState = () => ({ ...(current.saved === undefined ? {} : { saved: current.saved }), ...(current.onePass ? { onePass: true } : {}) });

async function reportFailure(jobId, error) {
	const message = diskFull(error)
		? 'The transcoder ran out of disk space. Use a smaller source or shorter clips and import again.'
		: errorReason(error);
	tracker?.fail();
	current.status = 'failed';
	current.failedEvent = {
		type: 'failed',
		jobId,
		error: message,
		fatal: !!error?.fatal,
		...savedState(),
		...(tracker ? { rungs: tracker.snapshot() } : {}),
		...(sourceFacts ? { sourceFacts } : {}),
		failure: {
			...diagnostics(),
			elapsedMs: Date.now() - current.startedAt,
			...(Number.isInteger(error?.exitCode) ? { exitCode: error.exitCode } : {}),
			...(error?.stopReason ? { stopReason: error.stopReason } : {}),
			...(Array.isArray(error?.stderrTail) ? { stderrTail: error.stderrTail } : {}),
		},
	};
	log('failed', { error: message, stage: stage.name });
	await reported(current.failedEvent);
}

/** The job's last event; the process does not end before it is sent. */
async function reported(body) {
	const job = current;
	job.reporting = true;
	try {
		await event(body);
	} finally {
		job.reporting = false;
	}
}

const server = createServer(async (req, res) => {
	if (req.method === 'POST') {
		// It is about to end: what is asked now would be lost with it
		if (draining) return void res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'container_stopping' }));
		answering++;
		res.once('close', () => { answering--; });
	}
	const send = (status, body) => {
		res.writeHead(status, { 'content-type': 'application/json' });
		res.end(JSON.stringify(body));
	};
	if (req.url === '/health') return send(200, { ok: true });
	if (req.url === '/status') return send(200, current
		? { ...publicState(current), ...(current.failedEvent ? { failedEvent: current.failedEvent } : { diagnostics: diagnostics() }) }
		: { status: 'idle' });
	if (req.url === '/studio-export' && req.method === 'GET') return send(200, { status: studioExport?.status ?? 'idle' });
	if (req.url === '/studio-export' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job?.spec || typeof job.exportId !== 'string') return send(400, { error: 'bad job' });
		if (studioExport?.id === job.exportId) return send(200, { status: studioExport.status });
		if (studioExport?.status === 'running') return send(409, { error: 'busy' });
		const state = { id: job.exportId, status: 'running' };
		studioExport = state;
		send(202, { status: state.status });
		void runStudioExport(job.spec, job.keepOriginal === true).then(() => {
			state.status = 'ready';
		}).catch((error) => {
			state.status = 'failed';
			log('studio export failed', { exportId: job.exportId, error: errorReason(error) });
		});
		return;
	}

	if (req.url === '/women' && req.method === 'GET') {
		if (!women) return send(200, { status: 'idle' });
		if (women.status !== 'running') women.heard = true;
		return send(200, { jobId: women.jobId, status: women.status, ...(women.audio ? { audio: true } : {}), ...(women.error ? { error: women.error, fatal: women.fatal } : {}) });
	}
	if (req.url === '/women' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!SAFE_JOB.test(job?.jobId || '') || !/^priv\/[A-Za-z0-9_-]+\/[a-z0-9]+$/.test(job.prefix || '')) return send(400, { error: 'bad job' });
		if (!(job.durationSeconds > 0)) return send(400, { error: 'bad length' });
		if (job.tracks !== undefined && !(Array.isArray(job.tracks) && job.tracks.every((t) => SAFE_TRACK.test(t?.id || '')))) return send(400, { error: 'bad tracks' });
		if (women?.status === 'running' || (current && ['starting', 'downloading', 'transcoding', 'uploading'].includes(current.status))) return send(409, { error: 'busy' });
		const state = { jobId: job.jobId, status: 'running' };
		women = state;
		send(202, { status: state.status });
		const t0 = Date.now();
		void runWomen(job).then(
			(made) => {
				log('blurred version made', { jobId: job.jobId, ...made, ms: Date.now() - t0 });
				Object.assign(state, { status: 'ready', audio: made.audio });
			},
			(error) => {
				log('blurred version failed', { jobId: job.jobId, error: String(error?.message || error) });
				// A file that is gone: the encode may just have moved to the other folder, and the next try asks where it is
				const gone = String(error?.message || '').startsWith('rendition_missing');
				Object.assign(state, { status: 'failed', error: errorReason(error), fatal: !!error?.fatal && !gone });
			},
		);
		return;
	}

	if (req.url === '/jobs' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job) return send(400, { error: 'bad job' });
		if (!job.jobId || !/^(pub|priv)\/[A-Za-z0-9-]+\/[a-z0-9]+$/.test(job.prefix || '')) return send(400, { error: 'bad job' });
		if (current && current.jobId === job.jobId) return send(200, publicState(current));
		if (current && ['downloading', 'transcoding', 'uploading'].includes(current.status)) return send(409, { error: 'busy', current: publicState(current) });
		current = { jobId: job.jobId, status: 'starting', progress: 0, startedAt: Date.now() };
		setStage('start');
		stderr = '';
		sourceFile = undefined;
		sourceBytesSoFar = 0;
		sourceFacts = null;
		sourceReading = null;
		probedStreams = {};
		tracker = null;
		multipartState = null;
		send(202, publicState(current));
		void runJob(job).then(async (result) => {
			// Read the result before committing the ready state. Exceptions in completion are
			// handled by the same rejection handler as an encode failure.
			log('ready', { totalMs: result.timings.totalMs, bytes: result.bytes });
			current.status = 'ready';
			current.progress = 1;
			current.result = result;
			await reported({ type: 'ready', jobId: job.jobId, result });
		}).catch((error) => reportFailure(job.jobId, error));
		return;
	}
	if (req.url === '/windows' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job || !SAFE_JOB.test(job.jobId || '') || !/^[0-9a-f]{32}$/.test(job.key || '') || !(job.spec?.source?.size > 0) || !Array.isArray(job.spec.rungs) || !job.spec.info) return send(400, { error: 'bad job' });
		if (busy()) return send(409, { error: 'busy' });
		const mine = { jobId: job.jobId, status: 'transcoding', progress: 0, startedAt: Date.now(), helps: true };
		current = mine;
		setStage('encode', 'windows');
		stderr = '';
		send(202, publicState(current));
		void runHelp(job).then((windows) => {
			log('helped', { windows });
			mine.status = 'ready';
		}, (error) => {
			log('helping failed', { error: errorReason(error), stderrTail: error?.stderrTail });
			mine.status = 'failed';
			mine.error = errorReason(error);
		}).then(() => fetch('http://split.internal/left', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mine.error ? { error: mine.error } : {}) })).catch((error) => log('could not say that it is done', { error: errorReason(error) }));
		return;
	}
	if (req.url === '/duplicate-frames' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job || !(Number.isFinite(job.durationSeconds) && job.durationSeconds > 0) ||
			(job.rung != null && !/^(?:240|360|480|540|720|1080|1440|2160)p$/.test(job.rung))) {
			return send(400, { error: 'bad job' });
		}
		if (busy()) return send(409, { error: 'busy' });
		reviewing = true;
		try {
			const input = job.rung ? `http://rendition.internal/${job.rung}/index.m3u8` : 'http://source.internal/src';
			const hashFrame = async (target, time) => {
				try {
					const seek = time == null ? [] : ['-ss', String(time)];
					const pixels = await runBuffer('ffmpeg', [
						'-hide_banner', '-nostdin', '-v', 'error', ...seek, '-i', target,
						'-frames:v', '1', '-vf', 'scale=9:8:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1',
					], FRAME_TIMEOUT_MS);
					return differenceHash(pixels);
				} catch {
					return null;
				}
			};
			const [keyframeHashes, thumbnailHash] = await Promise.all([
				Promise.all([0.25, 0.5, 0.75].map((fraction) => hashFrame(input, job.durationSeconds * fraction))),
				job.rung ? hashFrame('http://rendition.internal/thumb.jpg', null) : null,
			]);
			return send(200, { keyframeHashes, thumbnailHash });
		} finally {
			reviewing = false;
		}
	}
	if (req.url === '/thumbnail-choices' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job || !/^priv\/[A-Za-z0-9-]{8,64}\/cb[0-9a-f]{30}$/.test(job.prefix || '')
			|| !/^(360|480|720|1080)p$/.test(job.rung || '') || !(Number.isFinite(job.durationSeconds) && job.durationSeconds > 0)) {
			return send(400, { error: 'bad job' });
		}
		if (busy()) return send(409, { error: 'busy' });
		reviewing = true;
		const out = join(WORK, 'thumbnail-choices');
		try {
			await mkdir(out, { recursive: true });
			const files = await writeThumbnailChoices({ input: `http://rendition.internal/${job.rung}/index.m3u8`, out, durationSeconds: job.durationSeconds, run });
			await Promise.all(files.map((file) => put(`${job.prefix}/${file}`, join(out, file), 'choices.internal')));
			return send(200, { files });
		} catch (error) {
			log('thumbnail choices failed', { jobId: job.jobId, error: String(error?.message || error) });
			return send(500, { error: errorReason(error) });
		} finally {
			await rm(out, { recursive: true, force: true }).catch(() => undefined);
			reviewing = false;
		}
	}
	if (req.url === '/remux' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job) return send(400, { error: 'bad job' });
		if (!job.jobId || !/^(pub|priv)\/[A-Za-z0-9-]+\/[a-z0-9]+$/.test(job.prefix || '') || !Array.isArray(job.rungs)) return send(400, { error: 'bad job' });
		if (current && ['starting', 'downloading', 'transcoding', 'uploading'].includes(current.status)) return send(409, { error: 'busy' });
		const t0 = Date.now();
		try {
			const mp4 = await runRemux(job);
			log('remuxed', { jobId: job.jobId, rung: mp4.rung, bytes: mp4.bytes, ms: Date.now() - t0 });
			return send(200, { mp4 });
		} catch (error) {
			log('remux failed', { jobId: job.jobId, error: String(error?.message || error) });
			await rm(WORK, { recursive: true, force: true }).catch(() => undefined);
			return send(500, { error: errorReason(error), fatal: !!error?.fatal, ...(Array.isArray(error?.stderrTail) ? { stderrTail: error.stderrTail } : {}) });
		}
	}
	// Live recording review (VR9): frames and audio from an HLS VOD read through vod.internal
	if (req.url === '/review' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job) return send(400, { error: 'bad job' });
		if (!/^[A-Za-z0-9-]{8,64}$/.test(job.videoId || '') || !/^[a-z0-9]{8,32}$/.test(job.rev || '') || !/^http:\/\/vod\.internal\/[A-Za-z0-9._-]+\.m3u8$/.test(job.input || '') || job.reviewPrefix !== `review/${job.videoId}/${job.rev}/` || !job.review || typeof job.review !== 'object') {
			return send(400, { error: 'bad job' });
		}
		if (reviewing || (current && ['starting', 'downloading', 'transcoding', 'uploading'].includes(current.status))) return send(409, { error: 'busy' });
		reviewing = true;
		const t0 = Date.now();
		try {
			// One variant of a master playlist, so ffmpeg reads a single rendition
			const master = await fetch(job.input);
			if (!master.ok) throw Object.assign(new Error(`recording HTTP ${master.status}`), { fatal: master.status === 404 || master.status === 403 });
			const variant = reviewVariant(await master.text());
			const input = variant ? new URL(variant, job.input).toString() : job.input;
			const info = await probe(input);
			const out = await extractReview(job, input, info);
			if (!out.manifestKey) throw new Error('review media failed');
			log('live review media', { videoId: job.videoId, ms: Date.now() - t0 });
			return send(200, { manifestKey: out.manifestKey });
		} catch (error) {
			log('live review failed', { videoId: job.videoId, error: String(error?.message || error) });
			return send(500, { error: errorReason(error), fatal: !!error?.fatal });
		} finally {
			reviewing = false;
		}
	}
	// Captions (AUN-CAPTIONS §5.2): the audio only, read from source.internal, chunks under captions-work/<jobId>/.
	// One window of `chunks` chunks from `fromChunk` per call (any length: the Worker calls again for the
	// next window, and a failure redoes only this one). The last window writes the manifest.
	if (req.url === '/audio' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job) return send(400, { error: 'bad job' });
		if (!/^[A-Za-z0-9-]{8,64}$/.test(job.jobId || '') || !/^[A-Za-z0-9_-]{1,80}$/.test(job.videoId || '') || job.input !== 'http://source.internal/src' || job.prefix !== `captions-work/${job.jobId}/`) {
			return send(400, { error: 'bad job' });
		}
		const fromChunk = job.fromChunk === undefined ? 0 : job.fromChunk;
		// No `chunks` (an older Worker): everything from `fromChunk` in one pass
		const chunks = job.chunks === undefined ? 0 : job.chunks;
		if (!Number.isSafeInteger(fromChunk) || fromChunk < 0 || !Number.isSafeInteger(chunks) || chunks < 0 || chunks > 1000) return send(400, { error: 'bad job' });
		if (reviewing || (current && ['starting', 'downloading', 'transcoding', 'uploading'].includes(current.status))) return send(409, { error: 'busy' });
		reviewing = true;
		const t0 = Date.now();
		const dir = join(WORK, 'captions');
		try {
			await rm(dir, { recursive: true, force: true });
			await mkdir(join(dir, 'audio'), { recursive: true });
			let durationSeconds = Number(job.durationSeconds) || 0;
			if (fromChunk === 0 || !durationSeconds) {
				const meta = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', job.input]));
				const audio = (meta.streams || []).find((s) => s.codec_type === 'audio');
				if (!audio) return send(422, { error: 'no_audio', fatal: true });
				durationSeconds = Number(meta.format?.duration) || Number(audio.duration) || 0;
			}
			await run('ffmpeg', audioArgs({ input: job.input, out: join(dir, 'audio'), fromChunk, chunks }));
			const window = captionAudioWindow({ fromChunk, chunks: chunks || Infinity, durationSeconds, files: await readdir(join(dir, 'audio')) });
			if (window.error) throw new Error(window.error);
			for (const name of window.files) await put(`${job.prefix}audio/${name}`, join(dir, 'audio', name), 'review.internal');
			if (!window.last) {
				log('caption audio window', { jobId: job.jobId, fromChunk, chunks: window.files.length, ms: Date.now() - t0 });
				return send(200, { last: false, nextChunk: window.total, durationSeconds });
			}
			const manifest = captionAudioManifestFor({ jobId: job.jobId, videoId: job.videoId, prefix: job.prefix, durationSeconds, audioCount: window.total, now: new Date().toISOString() });
			await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
			await put(`${job.prefix}manifest.json`, join(dir, 'manifest.json'), 'review.internal');
			log('caption audio', { jobId: job.jobId, chunks: window.total, ms: Date.now() - t0 });
			return send(200, { last: true, nextChunk: window.total, durationSeconds, manifestKey: `${job.prefix}manifest.json` });
		} catch (error) {
			log('caption audio failed', { jobId: job.jobId, fromChunk, error: String(error?.message || error) });
			return send(500, { error: errorReason(error), fatal: !!error?.fatal });
		} finally {
			reviewing = false;
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		}
	}
	// Shorts suggestions (AUN-SHORTS-SUGGEST §6): one audio-only pass, profile.v1.json under shorts-audio/<videoId>/<rev>/
	if (req.url === '/audio-profile' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!audioProfileJobOk(job)) return send(400, { error: 'bad job' });
		if (busy()) return send(409, { error: 'busy' });
		reviewing = true;
		const t0 = Date.now();
		try {
			const out = await runAudioProfile(job);
			const ms = Date.now() - t0;
			log('audio profile', { jobId: job.jobId, source: out.source, durationSec: out.durationSec, ms });
			return send(200, { ...out, ms });
		} catch (error) {
			log('audio profile failed', { jobId: job.jobId, error: String(error?.message || error) });
			return send(error?.status === 422 ? 422 : 500, { error: errorReason(error), fatal: !!error?.fatal });
		} finally {
			reviewing = false;
		}
	}
	// Audio tracks (AUN-MULTI-AUDIO): normalise one track, list the source's streams, write the package
	if (req.url === '/audio-track' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job) return send(400, { error: 'bad job' });
		const sourceOk = job.input === 'http://audioin.internal/src' || (job.input === 'http://source.internal/src' && Number.isInteger(job.stream) && job.stream >= 0 && job.stream < 64);
		if (!SAFE_JOB.test(job.jobId || '') || !SAFE_VIDEO.test(job.videoId || '') || !SAFE_TRACK.test(job.trackId || '') || !sourceOk || job.out !== `audio/${job.videoId}/${job.trackId}/${TRACK_FILE}` || !(job.durationSeconds > 0) || (job.reviewPrefix !== undefined && !String(job.reviewPrefix).startsWith(`review/${job.videoId}/audio-${job.trackId}-`))) {
			return send(400, { error: 'bad job' });
		}
		if (busy()) return send(409, { error: 'busy' });
		reviewing = true;
		try {
			return send(200, await runAudioTrack(job));
		} catch (error) {
			log('audio track failed', { jobId: job.jobId, error: String(error?.message || error), stack: error?.stack });
			return send(500, audioFailure(error));
		} finally {
			reviewing = false;
			await rm(join(WORK, 'audio-track'), { recursive: true, force: true }).catch(() => undefined);
		}
	}
	if (req.url === '/audio-probe' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job) return send(400, { error: 'bad job' });
		if (!SAFE_JOB.test(job.jobId || '') || !SAFE_VIDEO.test(job.videoId || '')) return send(400, { error: 'bad job' });
		try {
			const meta = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', 'http://source.internal/src']));
			return send(200, { streams: audioStreams(meta) });
		} catch (error) {
			log('audio probe failed', { jobId: job.jobId, error: String(error?.message || error), stack: error?.stack });
			return send(500, audioFailure(error));
		}
	}
	if (req.url === '/audio-package' && req.method === 'POST') {
		const job = await readJobJson(req);
		if (!job) return send(400, { error: 'bad job' });
		if (!SAFE_JOB.test(job.jobId || '') || !/^(pub|priv)\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(job.prefix || '') || !Number.isInteger(job.version) || job.version < 1 || !Array.isArray(job.tracks) || !job.tracks.length || !job.tracks.every((t) => SAFE_TRACK.test(t?.id || ''))) {
			return send(400, { error: 'bad job' });
		}
		if (busy()) return send(409, { error: 'busy' });
		reviewing = true;
		const t0 = Date.now();
		let status, result;
		try {
			result = await runAudioPackage(job);
			status = 200;
			log('audio package', { jobId: job.jobId, tracks: result.trackIds.length, ms: Date.now() - t0 });
		} catch (error) {
			log('audio package failed', { jobId: job.jobId, error: String(error?.message || error), stack: error?.stack });
			status = 500;
			result = audioFailure(error);
		} finally {
			await rm(join(WORK, 'audio-package'), { recursive: true, force: true }).catch(() => undefined);
			reviewing = false;
		}
		return send(status, result);
	}
	send(404, { error: 'not found' });
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.on('SIGTERM', () => void drain());
	server.listen(PORT, () => log('listening', { port: server.address().port }));
}

export { audioProfileJobOk, download, keptOriginal, largeOriginal, probe };
