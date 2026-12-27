/** The windows a long source is encoded in, and joining them (container/windows.mjs, windowed-encode.mjs). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encodeWindows, moveFragment, fragmentTimes, outputRate, seekCheckArgs, seeksExactly, windowInputArgs, windowStart } from '../container/windows.mjs';
import { drained, encodeKey, joinedMaster, onePassInstead } from '../container/windowed-encode.mjs';
import { ladderFor, publishedMaster } from '../container/ladder.mjs';

const source = { durationSeconds: 7_000, fps: 25, rate: '25/1', format: 'mov,mp4,m4a,3gp,3g2,mj2' };
const box = (type: string, ...parts: (number | Buffer)[]) => {
	const body = Buffer.concat(parts.map((p) => (typeof p === 'number' ? Buffer.from(Uint32Array.of(p).buffer).swap32() : p)));
	const head = Buffer.alloc(8);
	head.writeUInt32BE(body.length + 8);
	head.write(type, 4, 'latin1');
	return Buffer.concat([head, body]);
};

describe('encode windows', () => {
	it('cover the source without a gap, the last one to its end', () => {
		const windows = encodeWindows(source)!;
		assert.equal(windows.length, 23);
		for (const [i, w] of windows.slice(0, -1).entries()) assert.equal(w.startFrame + w.frames!, windows[i + 1]!.startFrame);
		assert.equal(windows.at(-1)!.frames, null);
		assert.equal(windowStart(windows[1]!), 300);
	});

	it('start on a whole frame at a fractional rate, at most one frame after the segment boundary', () => {
		for (const w of encodeWindows({ ...source, fps: 29.97, rate: '30000/1001' })!) {
			assert.ok(Number.isInteger(w.startFrame));
			const late = windowStart(w) - w.index * 300;
			assert.ok(late >= -1e-6 && late < 1001 / 30000, `${w.index}: ${late}`);
		}
	});

	it('are not used for short sources, containers without an exact index, or a stream without a frame rate', () => {
		assert.equal(encodeWindows({ ...source, durationSeconds: 599 }), null);
		assert.equal(encodeWindows({ ...source, format: 'mpegts' }), null);
		assert.equal(encodeWindows({ ...source, format: 'avi' }), null);
		assert.equal(encodeWindows({ ...source, rate: '90000/1' }), null);
		assert.equal(encodeWindows({ ...source, rate: undefined }), null);
	});

	it('60 fps is encoded at 30, like the one pass', () => {
		assert.deepEqual(outputRate({ fps: 59.94, rate: '60000/1001' }), { num: 30, den: 1 });
		assert.deepEqual(outputRate({ fps: 25, rate: '25/1' }), { num: 25, den: 1 });
	});

	it('need every seek to land on a keyframe at or before the window, by the source\'s own clock', () => {
		const windows = encodeWindows({ ...source, durationSeconds: 900 })!;
		assert.equal(seekCheckArgs('src', windows, 10)[5], '308.000%+#1,608.000%+#1');
		assert.ok(seeksExactly('306.000000,K__\n604.5,K__\n', windows, 10));
		assert.ok(!seeksExactly('306.000000,___\n604.5,K__\n', windows, 10), 'not a keyframe');
		assert.ok(!seeksExactly('306.000000,K__\n611,K__\n', windows, 10), 'after the window starts');
		assert.ok(!seeksExactly('306.000000,K__\n', windows, 10), 'one is missing');
		assert.deepEqual(windowInputArgs(windows[1]!).slice(-2), ['-ss', '298.000']);
	});
});

describe('a fault of the windowed encode', () => {
	it('goes on as one pass, whatever it is; a failure that is not the windows\' keeps its meaning', () => {
		const ffmpeg = (more = {}) => Object.assign(new Error('ffmpeg exited 1'), { exitCode: 1, ...more });
		for (const error of [new Error('window playlist: no byte ranges'), new Error('fMP4: bad moof box'), new RangeError('The value of "value" is out of range'), new TypeError('x of undefined'), new SyntaxError('JSON')]) assert.ok(onePassInstead(error), error.message);
		for (const error of [drained(), ffmpeg(), ffmpeg({ exitCode: null, stopReason: 'SIGKILL' }), ffmpeg({ stderrTail: ['No space left on device'] }), Object.assign(new Error('write'), { code: 'ENOSPC' }), Object.assign(new Error('source_changed'), { fatal: true }), Object.assign(new Error('source_read_failed: x'), { sourceRead: true })]) assert.ok(!onePassInstead(error), error.message);
	});

	it('a time that would be negative is refused, not written', () => {
		for (const version of [0, 0x01000000]) assert.throws(() => moveFragment(box('moof', box('traf', version ? box('tfdt', version, 0, 10) : box('tfdt', version, 10))), { tfdt: -11, sidx: 0 }, 1), RangeError);
	});
});

describe('joining windows', () => {
	it('moves a fragment to its place in the whole, in 32 and 64 bit times', () => {
		const fragment = () => Buffer.concat([
			box('sidx', 0x01000000, 1, 12_800, 0, 1_000, 0, 0, 0, 0),
			box('moof', box('mfhd', 0, 1), box('traf', box('tfdt', 0, 1_000))),
			box('mdat', Buffer.from('tfdt inside the media is left alone')),
		]);
		const moved = moveFragment(fragment(), { tfdt: 50, sidx: 2 ** 33 }, 7);
		assert.deepEqual(fragmentTimes(moved), { tfdt: 1_050, sidx: 2 ** 33 + 1_000 });
		assert.equal(moved.length, fragment().length);
		assert.equal(moved.readUInt32BE(moved.indexOf('mfhd') + 8), 7);
		assert.deepEqual(moved.subarray(moved.indexOf('mdat')), fragment().subarray(fragment().indexOf('mdat')));
		assert.throws(() => moveFragment(fragment(), { tfdt: 2 ** 33, sidx: 0 }, 1), /does not fit/);
	});

	it('gives the master the bitrates of the whole, everything else from the first window', () => {
		const first = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_aud",URI="audio/index.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=9510,CODECS="mp4a.40.2"\naudio/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1,AVERAGE-BANDWIDTH=1,RESOLUTION=640x360,FRAME-RATE=25.000,CODECS="avc1.4d401e,mp4a.40.2"\n360p/index.m3u8\n';
		const master = publishedMaster(joinedMaster(first, { '360p': { peak: 700_000, average: 500_000 }, audio: { peak: 130_000, average: 128_000 } }), { hasAudio: true });
		assert.match(master, /BANDWIDTH=830000,AVERAGE-BANDWIDTH=628000,RESOLUTION=640x360,FRAME-RATE=25.000,CODECS="avc1.4d401e,mp4a.40.2",AUDIO=/);
	});

	it('saved work of another source, ladder, length or FFmpeg is not used', () => {
		const info = { ...source, hasAudio: true, width: 1280, height: 720 };
		const base = { rungs: ladderFor({ ...info, fps: 25 } as never), info, windows: encodeWindows(info)!, source: 'a', encoder: 'ffmpeg version 9.1' };
		const keys = [base, { ...base, source: 'b' }, { ...base, encoder: 'ffmpeg version 9.2' }, { ...base, rungs: base.rungs.slice(0, 1) }, { ...base, windows: encodeWindows(info, { windowSeconds: 600 })! }].map((o) => encodeKey(o as never));
		assert.equal(new Set(keys).size, keys.length);
		assert.equal(encodeKey(base as never), keys[0]);
	});
});
