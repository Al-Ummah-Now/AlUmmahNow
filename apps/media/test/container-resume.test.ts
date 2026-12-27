/** Real FFmpeg through the container server: a long encode that is stopped goes on from its saved windows. */
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
interface Message {
	event: { type: 'progress' | 'ready' | 'failed'; error?: string; fatal?: boolean; saved?: number; onePass?: boolean; result?: { bytes: number }; failure?: { stopReason?: string } };
	uploadedKeys: string[];
	work: { put: string[]; got: string[] };
	remoteReads: number;
}
interface Run {
	last: Message | null;
	code: number | null;
	log: string;
}

const PREFIX = 'priv/test/abcd';
let dir = '';
let missing = '';

/** One container life: until its last event, or until `stop` ends it at the first progress it says yes to. */
async function container(name: string, source: string, o: { env?: Record<string, string>; onePass?: boolean; signal?: NodeJS.Signals; stop?: (m: Message) => boolean } = {}): Promise<Run> {
	const server = fork(fileURLToPath(new URL('../container/server.mjs', import.meta.url)), [], {
		execArgv: ['--import', fileURLToPath(new URL('./fixtures/container-worker.mjs', import.meta.url))],
		env: {
			...process.env,
			TEST_SOURCE: join(dir, source),
			TEST_WORK: join(dir, `${name}-saved`),
			TEST_OUT: join(dir, `${name}-out`),
			TRANSCODER_PORT: '0',
			TRANSCODER_WORK_DIR: join(dir, `${name}-disk`),
			TRANSCODER_WINDOW_SECONDS: '6',
			TRANSCODER_WINDOWED_FROM: '12',
			...o.env,
		},
		silent: true,
	});
	let log = '';
	let last: Message | null = null;
	let stopped = false;
	const closed = once(server, 'close') as Promise<[number | null]>;
	server.stderr!.on('data', (data) => { log += String(data); });
	server.on('message', (message: Message) => {
		if (message.event.type !== 'progress') {
			last = message;
			// Its own container is stopped by the Worker once the job is over
			if (!stopped) server.kill('SIGTERM');
		} else if (!stopped && o.stop?.(message)) {
			stopped = true;
			server.kill(o.signal);
		}
	});
	try {
		const port = await new Promise<number>((resolve, reject) => {
			server.stdout!.on('data', (data) => {
				log += String(data);
				const found = /"msg":"listening".*?"port":(\d+)/.exec(log)?.[1];
				if (found) resolve(Number(found));
			});
			void closed.then(() => reject(new Error(log)));
		});
		const res = await fetch(`http://127.0.0.1:${port}/jobs`, { method: 'POST', body: JSON.stringify({ jobId: 'resume-job', prefix: PREFIX, ...(o.onePass ? { onePass: true } : {}) }) });
		assert.equal(res.status, 202);
		await res.body?.cancel();
	} catch (error) {
		server.kill('SIGKILL');
		throw error;
	}
	const [code] = await closed;
	return { last, code, log };
}

const saved = (name: string) => (existsSync(join(dir, `${name}-saved`)) ? readdirSync(join(dir, `${name}-saved`)).filter((f) => /^w\d+\.json$/.test(f)).map((f) => Number(/\d+/.exec(f)![0])).sort((a, b) => a - b) : []);
const windowsEncoded = (run: Run) => run.last!.work.put.filter((n) => /^w\d+\.json$/.test(n));
const file = (name: string, rel: string) => join(dir, `${name}-out`, PREFIX, rel);
async function packets(playlist: string): Promise<string[]> {
	const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_entries', 'packet=pts,duration,flags', '-of', 'csv=p=0', playlist], { maxBuffer: 64 * 1024 ** 2 });
	return stdout.split('\n').filter(Boolean).sort((a, b) => Number(a.split(',')[0]) - Number(b.split(',')[0]));
}

/** What viewers get is what one pass writes: every frame at its time, keyframes where they were, the same sound. */
async function sameAsOnePass(name: string, reference: string, sound = true) {
	for (const rel of sound ? ['360p/index.m3u8', 'audio/index.m3u8'] : ['360p/index.m3u8']) assert.deepEqual(await packets(file(name, rel)), await packets(file(reference, rel)), rel);
	if (sound) assert.ok(readFileSync(file(name, 'audio/stream.mp4')).equals(readFileSync(file(reference, 'audio/stream.mp4'))), 'the sound is the same file');
	else assert.ok(!existsSync(file(name, 'audio/index.m3u8')));
	const shape = (n: string, rel: string) => readFileSync(file(n, rel), 'utf8').replace(/BANDWIDTH=\d+/g, 'BANDWIDTH=').replace(/#EXT-X-BYTERANGE:.*|BYTERANGE="[^"]*"/g, '');
	assert.equal(shape(name, 'master.m3u8'), shape(reference, 'master.m3u8'));
	const lengths = (n: string) => [...readFileSync(file(n, '360p/index.m3u8'), 'utf8').matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]).toFixed(3));
	assert.deepEqual(lengths(name), lengths(reference));
	// The joined file plays through without a decoder error, across every join
	const { stderr } = await exec('ffmpeg', ['-v', 'error', '-xerror', '-i', file(name, '360p/index.m3u8'), '-f', 'null', '-']);
	assert.equal(stderr, '');
	const { stderr: picture } = await exec('ffmpeg', ['-hide_banner', '-i', file(name, '360p/index.m3u8'), '-i', file(reference, '360p/index.m3u8'), '-lavfi', 'ssim', '-f', 'null', '-']);
	const ssim = Number(/All:([\d.]+)/.exec(picture)?.[1]);
	assert.ok(ssim > 0.99, `the picture is the same (SSIM ${ssim})`);
}

const ONE_PASS = { TRANSCODER_WINDOWED_FROM: '99999' };
const tone = ['-f', 'lavfi', '-i', "sine=1000:r=48000,volume='if(lt(mod(t,5),0.1),1,0.05)':eval=frame"];
const picture = (rate: string) => ['-f', 'lavfi', '-i', `testsrc2=s=640x360:r=${rate}`];
const h264 = (gop: number) => ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', String(gop)];

before(async () => {
	dir = mkdtempSync(join(tmpdir(), 'media-container-resume-'));
	const make = (name: string, ...args: string[]) => exec('ffmpeg', ['-v', 'error', '-y', ...args, join(dir, name)]);
	try {
		await Promise.all([
			// Keyframes 10 s apart, so no window starts on one
			make('long.mp4', ...picture('25'), ...tone, '-t', '44', ...h264(250), '-c:a', 'aac'),
			// Times that start at 7 s, sound later than the picture
			make('offset.mkv', ...picture('24000/1001'), '-itsoffset', '0.7', ...tone, '-map', '0', '-map', '1', '-t', '26', ...h264(48), '-c:a', 'aac', '-output_ts_offset', '7'),
			make('short.mp4', ...picture('25'), ...tone, '-filter_complex', '[0:v]trim=end=9[v]', '-map', '[v]', '-map', '1:a', '-t', '26', ...h264(50), '-c:a', 'aac'),
			make('silent.mp4', ...picture('25'), '-t', '20', ...h264(50)),
			make('stream.ts', ...picture('25'), ...tone, '-t', '14', ...h264(50), '-c:a', 'aac'),
		]);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || process.env.CI) throw error;
		missing = 'ffmpeg is unavailable';
	}
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe('a stopped long encode', { concurrency: 2, timeout: 240_000 }, () => {
	it('told to stop: saves the window it is in, says so, and the next container encodes only the rest', async (t) => {
		if (missing) return t.skip(missing);
		const [stopped] = await Promise.all([
			container('told', 'long.mp4', { signal: 'SIGTERM', stop: (m) => (m.event.saved ?? 0) >= 2 }),
			container('told-one', 'long.mp4', { env: ONE_PASS }),
		]);
		assert.equal(stopped.code, 143);
		assert.equal(stopped.last?.event.type, 'failed', stopped.log);
		assert.equal(stopped.last.event.error, 'container_restarted');
		assert.equal(stopped.last.event.fatal, false);
		const kept = saved('told');
		assert.ok(kept.length >= 2 && kept.length < 7, `windows ${kept}`);
		assert.equal(stopped.last.event.saved, kept.length);
		assert.deepEqual(stopped.last.uploadedKeys, [], 'nothing unfinished is where viewers read');

		const resumed = await container('told', 'long.mp4');
		assert.equal(resumed.last?.event.type, 'ready', resumed.log);
		assert.equal(resumed.code, 143, 'an idle container ends when told to');
		assert.deepEqual(windowsEncoded(resumed).length, 7 - kept.length, 'saved windows are not encoded again');
		assert.ok(!resumed.last!.work.put.includes('audio.mp4'), 'nor is the sound');
		assert.ok(resumed.last!.uploadedKeys.every((k) => !/w\d|\.json$/.test(k.slice(PREFIX.length))), resumed.last!.uploadedKeys.join(' '));
		await sameAsOnePass('told', 'told-one');
	});

	it('killed again and again without a word: every container adds to the work, and it finishes', async (t) => {
		if (missing) return t.skip(missing);
		let lives = 0;
		let before = 0;
		for (;;) {
			assert.ok(++lives < 9, 'it ends');
			const from = before;
			const run = await container('killed', 'long.mp4', { signal: 'SIGKILL', stop: (m) => (m.event.saved ?? 0) > from });
			if (run.last) {
				assert.equal(run.last.event.type, 'ready', run.log);
				break;
			}
			before = saved('killed').length;
			assert.ok(before > from, `more is saved after life ${lives}`);
		}
		assert.ok(lives >= 3, `it was killed ${lives - 1} times`);
		await container('killed-one', 'long.mp4', { env: ONE_PASS });
		await sameAsOnePass('killed', 'killed-one');
	});

	it('a window whose files were not all written is encoded again', async (t) => {
		if (missing) return t.skip(missing);
		await container('part', 'long.mp4', { signal: 'SIGTERM', stop: (m) => (m.event.saved ?? 0) >= 3 });
		rmSync(join(dir, 'part-saved', 'w1.json'));
		writeFileSync(join(dir, 'part-saved', 'w1-360p.mp4'), 'half');
		const resumed = await container('part', 'long.mp4');
		assert.equal(resumed.last?.event.type, 'ready', resumed.log);
		assert.deepEqual(windowsEncoded(resumed)[0], 'w1.json');
	});
});

describe('the windowed way itself fails', { concurrency: 2, timeout: 120_000 }, () => {
	for (const [name, spoil] of [
		['a saved window is not the fMP4 its facts say', (at: string) => writeFileSync(join(at, 'w1-360p.mp4'), readFileSync(join(at, 'w1-360p.mp4')).fill(7))],
		['the sound would start before the file does', (at: string) => {
			const facts = JSON.parse(readFileSync(join(at, 'w0.json'), 'utf8'));
			facts.sound.times.tfdt = -1_000_000;
			writeFileSync(join(at, 'w0.json'), JSON.stringify(facts));
		}],
	] as const) {
		it(`${name}: one pass at once, and the next attempt does not try the windows again`, async (t) => {
			if (missing) return t.skip(missing);
			const id = `spoilt-${name.length}`;
			await container(id, 'long.mp4', { signal: 'SIGTERM', stop: (m) => (m.event.saved ?? 0) >= 3 });
			spoil(join(dir, `${id}-saved`));
			const events: Message['event'][] = [];
			const run = await container(id, 'long.mp4', { stop: (m) => (events.push(m.event), false) });
			assert.equal(run.last?.event.type, 'ready', run.log);
			assert.match(run.log, /"msg":"one pass"/);
			const after = events.slice(events.findIndex((e) => e.onePass));
			assert.ok(after.length && after.every((e) => e.onePass && e.saved === 0), JSON.stringify(events));
			const again = await container(id, 'long.mp4');
			assert.match(again.log, /"reason":"an earlier attempt: /);
			assert.ok(!/window resumed/.test(again.log));
			await container(`${id}-one`, 'long.mp4', { env: ONE_PASS });
			await sameAsOnePass(id, `${id}-one`);
		});
	}

	it('FFmpeg fails on a window but not on the whole: tried again, and the last attempt is one pass', async (t) => {
		if (missing) return t.skip(missing);
		const bin = join(dir, 'bin');
		mkdirSync(bin);
		const { stdout } = await exec('which', ['ffmpeg']);
		writeFileSync(join(bin, 'ffmpeg'), `#!/bin/sh\ncase "$*" in *-noaccurate_seek*) echo broken >&2; exit 1;; esac\nexec ${stdout.trim()} "$@"\n`);
		chmodSync(join(bin, 'ffmpeg'), 0o755);
		const env = { PATH: `${bin}:${process.env.PATH}` };
		const run = await container('broken', 'silent.mp4', { env });
		assert.equal(run.last?.event.type, 'failed', run.log);
		assert.equal(run.last.event.error, 'ffmpeg exited 1');
		assert.equal(run.last.event.fatal, false);
		const last = await container('broken', 'silent.mp4', { env, onePass: true });
		assert.equal(last.last?.event.type, 'ready', last.log);
	});
});

describe('told to stop during one pass', { concurrency: 2, timeout: 120_000 }, () => {
	const one = { signal: 'SIGTERM', stop: () => true } as const;
	it('it runs to its end', async (t) => {
		if (missing) return t.skip(missing);
		const run = await container('finish', 'long.mp4', { ...one, env: ONE_PASS });
		assert.equal(run.last?.event.type, 'ready', run.log);
		assert.equal(run.code, 143);
	});

	it('or, when that takes too long, says it was stopped before the platform kills it', async (t) => {
		if (missing) return t.skip(missing);
		const run = await container('late', 'long.mp4', { ...one, env: { ...ONE_PASS, TRANSCODER_DRAIN_LIMIT_MS: '1' } });
		assert.equal(run.last?.event.error, 'container_restarted', run.log);
		assert.equal(run.last.event.fatal, false);
		assert.equal(run.code, 143);
	});
});

// By itself: its container reads the original through a loopback server of its own, whose port must not be one
// that another test's container listens on (macOS lets both have it)
describe('a stopped encode of an original read in place', { timeout: 120_000 }, () => {
	it('a large original is not read through again for its hash', async (t) => {
		if (missing) return t.skip(missing);
		// A sparse MP4 free box takes it over the size from which originals are read in place
		const large = join(dir, 'large.mp4');
		copyFileSync(join(dir, 'silent.mp4'), large);
		const size = 5n * 1024n ** 3n;
		const header = Buffer.alloc(16);
		header.writeUInt32BE(1);
		header.write('free', 4);
		header.writeBigUInt64BE(size, 8);
		const clip = statSync(large).size;
		appendFileSync(large, header);
		truncateSync(large, clip + Number(size));
		const stopped = await container('large', 'large.mp4', { signal: 'SIGTERM', stop: (m) => (m.event.saved ?? 0) >= 1 });
		assert.equal(stopped.last?.event.type, 'failed', stopped.log);
		assert.ok(stopped.last.work.put.includes('source.json'));
		const resumed = await container('large', 'large.mp4');
		assert.equal(resumed.last?.event.type, 'ready', resumed.log);
		assert.ok(resumed.last.work.got.includes('source.json'));
		assert.ok(resumed.last.remoteReads < 80, `${resumed.last.remoteReads} ranges; the hash alone takes 81`);
	});
});

describe('windows joined', { concurrency: 2, timeout: 240_000 }, () => {
	for (const [source, sound] of [['offset.mkv', true], ['silent.mp4', false]] as const) {
		it(`${source}: as one pass writes it`, async (t) => {
			if (missing) return t.skip(missing);
			const [run] = await Promise.all([container(source, source), container(`${source}-one`, source, { env: ONE_PASS })]);
			assert.equal(run.last?.event.type, 'ready', run.log);
			assert.ok(windowsEncoded(run).length >= 3, run.log);
			await sameAsOnePass(source, `${source}-one`, sound);
		});
	}

	it('a picture that ends long before its container is encoded in one pass, whole', async (t) => {
		if (missing) return t.skip(missing);
		const [run] = await Promise.all([container('short', 'short.mp4'), container('short-one', 'short.mp4', { env: ONE_PASS })]);
		assert.equal(run.last?.event.type, 'ready', run.log);
		assert.match(run.log, /"msg":"one pass"/);
		await sameAsOnePass('short', 'short-one');
	});

	it('storage that does not answer costs the saving, never the encode', async (t) => {
		if (missing) return t.skip(missing);
		const run = await container('nostore', 'silent.mp4', { env: { TEST_WORK_FAILS: '1', TRANSCODER_WORK_BACKOFF_MS: '1' } });
		assert.equal(run.last?.event.type, 'ready', run.log);
		assert.deepEqual(windowsEncoded(run), []);
	});

	it('a container without an index is encoded in one pass', async (t) => {
		if (missing) return t.skip(missing);
		const run = await container('ts', 'stream.ts');
		assert.equal(run.last?.event.type, 'ready', run.log);
		assert.deepEqual(run.last!.work.put, []);
	});
});
