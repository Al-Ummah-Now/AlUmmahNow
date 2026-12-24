/** Caption audio of any length (owner 2026-12-20): windows, continuations and resumption. Pure: no ffmpeg here. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CAPTION_AUDIO_WINDOW_CHUNKS, isCaptionAudioJobMessage, type CaptionAudioJobMessage } from '@al-ummah/shared-types';
import { AUDIO_CHUNK_SECONDS, audioArgs, captionAudioManifestFor, captionAudioWindow } from '../container/review.mjs';
import { captionAudioContinuation, captionAudioStep, extractCaptionWindows, handleCaptionAudioJob, type CaptionAudioOutcome } from '../src/caption-audio';

const JOB: CaptionAudioJobMessage = { kind: 'caption_audio', jobId: 'job-000001', videoId: 'v1', out: 'captions-work/job-000001/', queuedAt: '2026-12-20T00:00:00.000Z' };
const names = (from: number, n: number) => Array.from({ length: n }, (_, i) => `${String(from + i).padStart(3, '0')}.mp3`);

/** What ffmpeg's segmenter writes for one window of a source of `seconds` (audio to the end). */
function ffmpegWindow(seconds: number, fromChunk: number, chunks: number): string[] {
	const total = Math.ceil(seconds / AUDIO_CHUNK_SECONDS);
	return names(fromChunk, Math.max(0, Math.min(chunks, total - fromChunk)));
}

/**
 * The whole extraction as the Durable Object and the queue run it: windows until a delivery's
 * budget of `windowsPerDelivery` windows is used, then a continuation message. `failAt` fails that
 * window once (its delivery is retried).
 */
function runJob(seconds: number, windowsPerDelivery: number, failAt?: number) {
	let message: CaptionAudioJobMessage = JOB;
	let deliveries = 0;
	let windows = 0;
	let failed = false;
	const uploaded = new Set<string>();
	for (;;) {
		deliveries++;
		assert.ok(isCaptionAudioJobMessage(message), 'every continuation is a valid message');
		let from = message.fromChunk ?? 0;
		let duration = message.durationSeconds;
		let done: { manifestKey: string; total: number } | null = null;
		let retried = false;
		for (let w = 0; w < windowsPerDelivery; w++) {
			if (failAt === from && !failed) {
				failed = true;
				retried = true;
				break;
			}
			windows++;
			const args = audioArgs({ input: 'http://source.internal/src', out: 'out', fromChunk: from, chunks: CAPTION_AUDIO_WINDOW_CHUNKS });
			if (from) assert.equal(args[args.indexOf('-ss') + 1], String(from * AUDIO_CHUNK_SECONDS));
			const win = captionAudioWindow({ fromChunk: from, chunks: CAPTION_AUDIO_WINDOW_CHUNKS, durationSeconds: duration ?? seconds, files: ffmpegWindow(seconds, from, CAPTION_AUDIO_WINDOW_CHUNKS) });
			assert.ok(!('error' in win && win.error), `window at ${from}`);
			for (const f of win.files!) uploaded.add(f);
			const body = win.last ? { last: true, nextChunk: win.total, durationSeconds: seconds, manifestKey: `${JOB.out}manifest.json` } : { last: false, nextChunk: win.total, durationSeconds: seconds };
			const step = captionAudioStep(body, from, JOB.out);
			assert.ok(step, 'a usable answer');
			if (step.last) {
				done = { manifestKey: step.manifestKey, total: win.total! };
				break;
			}
			from = step.nextChunk;
			duration = step.durationSeconds;
		}
		if (done) return { deliveries, windows, uploaded, total: done.total };
		// A failed window with no progress in this delivery: the same message comes again (queue retry);
		// after progress, or at the end of the delivery's time, the job is sent on from `from`
		const progressed = from > (message.fromChunk ?? 0);
		if (!retried || progressed) message = captionAudioContinuation(message, from, duration, message.studioSource ?? '');
		assert.ok(deliveries < 1000, 'no endless loop');
	}
}

describe('caption audio of any length', () => {
	it('a 6-hour source: 36 chunks in 6 windows, sent on when a delivery is used up', () => {
		const r = runJob(6 * 3600, 2);
		assert.equal(r.total, 36);
		assert.equal(r.windows, 6);
		assert.equal(r.deliveries, 3);
		assert.deepEqual([...r.uploaded].sort(), names(0, 36));
		const m = captionAudioManifestFor({ jobId: JOB.jobId, videoId: JOB.videoId, prefix: JOB.out, durationSeconds: 6 * 3600, audioCount: r.total, now: 'x' });
		assert.equal(m.audio.length, 36);
		assert.equal(m.audio[35].key, `${JOB.out}audio/035.mp3`);
		assert.deepEqual([m.audio[35].startMs, m.audio[35].endMs], [35 * 600_000, 36 * 600_000]);
	});

	it('a 40-hour source: 241 chunks with the last one ending where the source ends', () => {
		const r = runJob(40 * 3600 + 30, 3);
		assert.equal(r.total, 241);
		const m = captionAudioManifestFor({ jobId: JOB.jobId, videoId: JOB.videoId, prefix: JOB.out, durationSeconds: 40 * 3600 + 30, audioCount: r.total, now: 'x' });
		assert.equal(m.audio[240].endMs, (40 * 3600 + 30) * 1000);
		assert.equal(m.durationMs, (40 * 3600 + 30) * 1000);
	});

	it('a failure resumes at the window that failed, not at the start', () => {
		const r = runJob(6 * 3600, 2, 18);
		assert.equal(r.total, 36);
		// No window ran twice: the job went on from chunk 18
		assert.equal(r.windows, 6);
		assert.equal(r.deliveries, 4);
		// A failure on a delivery's first window is the queue's retry of that window alone
		const first = runJob(6 * 3600, 2, 12);
		assert.deepEqual([first.total, first.windows, first.deliveries], [36, 6, 4]);
	});

	it('a short video is still one delivery and one window', () => {
		const r = runJob(25 * 60, 10);
		assert.deepEqual([r.total, r.windows, r.deliveries], [3, 1, 1]);
	});

	it('a window that comes back short ends the audio (the track stops before the container)', () => {
		const w = captionAudioWindow({ fromChunk: 12, chunks: 6, durationSeconds: 6 * 3600, files: names(12, 2) });
		assert.deepEqual([w.last, w.total], [true, 14]);
		const empty = captionAudioWindow({ fromChunk: 12, chunks: 6, durationSeconds: 6 * 3600, files: [] });
		assert.deepEqual([empty.last, empty.total], [true, 12]);
	});

	it('no audio at all on the first window is an error, files of other windows are ignored', () => {
		assert.ok(captionAudioWindow({ fromChunk: 0, chunks: 6, durationSeconds: 100, files: [] }).error);
		const w = captionAudioWindow({ fromChunk: 6, chunks: 6, durationSeconds: 7200, files: [...names(6, 6), '012.mp3', 'x.txt'] });
		assert.deepEqual(w.files, names(6, 6));
		assert.equal(w.last, true);
	});

	it('an answer with no progress or the wrong manifest is refused (never a loop)', () => {
		assert.equal(captionAudioStep({ last: false, nextChunk: 6 }, 6, JOB.out), null);
		assert.equal(captionAudioStep({ last: false }, 0, JOB.out), null);
		assert.equal(captionAudioStep({ last: true, manifestKey: 'review/other/manifest.json' }, 0, JOB.out), null);
		// An older container: the whole video in one answer
		assert.deepEqual(captionAudioStep({ manifestKey: `${JOB.out}manifest.json` }, 0, JOB.out), { last: true, manifestKey: `${JOB.out}manifest.json` });
	});

	it('the first window has no seek and the arguments number files from the window', () => {
		const first = audioArgs({ input: 'src', out: 'out', fromChunk: 0, chunks: 6 });
		assert.equal(first.includes('-ss'), false);
		assert.equal(first[first.indexOf('-t') + 1], String(6 * AUDIO_CHUNK_SECONDS));
		const later = audioArgs({ input: 'src', out: 'out', fromChunk: 1200, chunks: 6 });
		assert.ok(later.indexOf('-ss') < later.indexOf('-i'), 'an input seek');
		assert.equal(later[later.indexOf('-segment_start_number') + 1], '1200');
		assert.equal(audioArgs({ input: 'src', out: 'out' }).includes('-t'), false, 'review audio: the whole file');
	});

	it('a continuation message carries the resume point and is checked', () => {
		const next = captionAudioContinuation(JOB, 12, 21_600, '');
		assert.ok(isCaptionAudioJobMessage(next));
		assert.deepEqual([next.fromChunk, next.durationSeconds], [12, 21_600]);
		assert.equal(isCaptionAudioJobMessage({ ...next, fromChunk: -1 }), false);
		assert.equal(isCaptionAudioJobMessage({ ...next, durationSeconds: 0 }), false);
	});

	it('which Studio edit to listen to stays with the job in every continuation, and only a real one is taken', () => {
		assert.equal('studioSource' in captionAudioContinuation(JOB, 12, 21_600, ''), false, 'a creator’s job listens to what it always did');
		for (const studioSource of ['original', '0b8f3c1e-7d2a-4c55-9a53-1f0e6b7c8d90']) {
			const next = captionAudioContinuation({ ...JOB, studioSource }, 12, 21_600, studioSource);
			assert.ok(isCaptionAudioJobMessage(next));
			assert.equal(next.studioSource, studioSource);
		}
		for (const studioSource of ['', '../v2', 'latest', 7]) assert.equal(isCaptionAudioJobMessage({ ...JOB, studioSource }), false, String(studioSource));
	});
});

describe('which media was read', () => {
	const EDIT = '0b8f3c1e-7d2a-4c55-9a53-1f0e6b7c8d90';
	const EDITED: CaptionAudioJobMessage = { ...JOB, studioSource: EDIT };
	const last = { ok: true, status: 200, body: { last: true, manifestKey: `${JOB.out}manifest.json` } };

	it('is in the report and in every end of a delivery', async () => {
		for (const [job, source] of [[EDITED, EDIT], [JOB, '']] as const) {
			const reports: unknown[] = [];
			const run = (answer: () => unknown, deliveryMs?: number) => extractCaptionWindows(job, async () => answer() as never, async (body) => void reports.push(body), deliveryMs);
			assert.deepEqual(await run(() => last), { outcome: 'ready', source });
			assert.deepEqual(reports, [{ ok: true, manifestKey: `${JOB.out}manifest.json`, source }]);
			assert.deepEqual(await run(() => ({ ok: true, status: 200, body: { last: false, nextChunk: 6 } }), 0), { outcome: 'more', fromChunk: 6, source });
			assert.deepEqual(await run(() => ({ ok: false, status: 409, body: {} })), { outcome: 'busy', source });
			assert.deepEqual(await run(() => ({ ok: false, status: 422, body: { error: 'no_audio', fatal: true } })), { outcome: 'failed', error: 'no_audio', fatal: true, source });
		}
	});

	it('a window that fails after progress sends the job on from it, with its media', async () => {
		let calls = 0;
		const out = await extractCaptionWindows(EDITED, async () => {
			if (calls++) throw new Error('container gone');
			return { ok: true, status: 200, body: { last: false, nextChunk: 6, durationSeconds: 7200 } };
		}, async () => undefined);
		assert.deepEqual(out, { outcome: 'more', fromChunk: 6, durationSeconds: 7200, source: EDIT });
	});

	/** One delivery through the queue consumer, with the Durable Object's answer. */
	async function deliver(job: CaptionAudioJobMessage, answer: CaptionAudioOutcome | Error, attempts = 99, sign: number | Error = 200) {
		const signs: any[] = [];
		let extracted = 0;
		const sent: CaptionAudioJobMessage[] = [];
		const reports: any[] = [];
		const env = {
			INTERNAL_API_KEY: 'k', VIDEOS: { fetch: async (req: Request) => {
				const body = await req.json();
				if (!new URL(req.url).pathname.endsWith('/progress')) return reports.push(body), new Response('{}');
				signs.push(body);
				if (sign instanceof Error) throw sign;
				return new Response('{}', { status: sign });
			} },
			TRANSCODE_QUEUE: { send: async (m: CaptionAudioJobMessage) => void sent.push(m) },
			TRANSCODER: { idFromName: (name: string) => name, get: () => ({ extractCaptionAudio: async () => { extracted++; if (answer instanceof Error) throw answer; return answer; } }) },
		};
		const state = { acked: false, retried: false };
		await handleCaptionAudioJob({ body: job, attempts, ack: () => { state.acked = true; }, retry: () => { state.retried = true; } } as never, env as never);
		return { sent, reports, signs, extracted, ...state };
	}

	it('a Durable Object from before the choice read the original: the next delivery does not claim the edit', async () => {
		const old = await deliver(EDITED, { outcome: 'more', fromChunk: 6 });
		assert.deepEqual([old.acked, old.sent.length, 'studioSource' in old.sent[0]!], [true, 1, false]);
		const current = await deliver(EDITED, { outcome: 'more', fromChunk: 6, source: EDIT });
		assert.equal(current.sent[0]!.studioSource, EDIT);
		// So the job's last window, by a new one, reports the original
		const reports: any[] = [];
		await extractCaptionWindows(old.sent[0]!, async () => last, async (body) => void reports.push(body));
		assert.equal(reports[0].source, '');
	});

	it('giving up says it too, and says nothing when the Durable Object did not', async () => {
		const failed = { outcome: 'failed', error: 'no_audio', fatal: true } as const;
		assert.deepEqual((await deliver(EDITED, { ...failed, source: EDIT })).reports, [{ ok: false, error: 'no_audio', retryable: false, source: EDIT }]);
		assert.deepEqual((await deliver(EDITED, failed)).reports, [{ ok: false, error: 'no_audio', retryable: false }]);
		assert.deepEqual((await deliver(EDITED, new Error('DO reset'))).reports, [{ ok: false, error: 'DO reset', retryable: true, source: EDIT }], 'nothing was read at all');
	});

	it('says it has the job in hand before every delivery, and every message and report says which run it is', async () => {
		const job = { ...EDITED, run: 2 };
		const more = await deliver(job, { outcome: 'more', fromChunk: 6, source: EDIT });
		assert.deepEqual([more.signs, more.sent[0]!.run], [[{ status: 'extracting', run: 2 }], 2]);
		assert.deepEqual((await deliver(job, { outcome: 'failed', error: 'no_audio', fatal: true, source: EDIT })).reports, [{ ok: false, error: 'no_audio', retryable: false, source: EDIT, run: 2 }]);
		assert.deepEqual((await deliver(EDITED, { outcome: 'ready', source: EDIT })).signs, [{ status: 'extracting' }], 'a message from before the runs');
	});

	it('takes no audio nobody waits for; an api-videos that cannot answer is no reason not to', async () => {
		for (const gone of [409, 404]) {
			const out = await deliver(EDITED, { outcome: 'more', fromChunk: 6, source: EDIT }, 1, gone);
			assert.deepEqual([out.extracted, out.acked, out.retried, out.sent.length, out.reports.length], [0, true, false, 0, 0], String(gone));
		}
		for (const down of [400, 500, new Error('unreachable')]) assert.equal((await deliver(EDITED, { outcome: 'ready', source: EDIT }, 1, down)).extracted, 1, String(down));
	});
});
