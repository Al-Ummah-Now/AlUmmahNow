/** The one pass whose segments go to their upload as they are written (container/rolling-pass.mjs). */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { bareSegment, rollingPass, singleFilePlaylist } from '../container/rolling-pass.mjs';

const styp = Buffer.from([0, 0, 0, 12, ...Buffer.from('styp'), 1, 2, 3, 4]);
const segment = (n: number) => Buffer.concat([styp, Buffer.alloc(100, n)]);
const playlist = (n: number) => ['#EXTM3U', '#EXT-X-MAP:URI="init_0.mp4"', ...Array.from({ length: n }, (_, i) => `#EXTINF:6.000000,\nseg_${String(i).padStart(5, '0')}.m4s`), '#EXT-X-ENDLIST', ''].join('\n');

/** An upload that takes `slow` ms a write */
class FakeUpload {
	written: Buffer[] = [];
	state = 'open';
	constructor(private readonly slow = 0, private readonly failAt = Infinity) {}
	async write(buf: Buffer) {
		if (this.slow) await wait(this.slow);
		if (this.written.length >= this.failAt) throw new Error('storage');
		this.written.push(Buffer.from(buf));
	}
	async finish() { this.state = 'complete'; }
	async abort() { if (this.state === 'open') this.state = 'aborted'; }
}

let out = '';
beforeEach(() => { out = mkdtempSync(join(tmpdir(), 'media-rolling-')); });
afterEach(() => rmSync(out, { recursive: true, force: true }));
const pass = (upload: FakeUpload, encode: (o: { signal: AbortSignal; onSpawn: (c: { kill(s: string): boolean }) => void }) => Promise<unknown>, extra = {}) =>
	rollingPass({ out, renditions: ['360p'], uploadOf: () => upload as never, encode, log: () => {}, lookMs: 2, ...extra });
const write = (n: number) => writeFileSync(join(out, '360p', `seg_${String(n).padStart(5, '0')}.m4s`), segment(n));

describe('the rolling pass', () => {
	it('sends init and segments in order without their styp, deletes them, and writes the one file\'s playlist', async () => {
		const upload = new FakeUpload();
		await pass(upload, async () => {
			writeFileSync(join(out, '360p', 'init_0.mp4'), 'init');
			for (let n = 0; n < 12; n++) {
				write(n);
				writeFileSync(join(out, '360p', 'seg_99999.m4s.tmp'), 'not whole');
				if (n % 4 === 0) await wait(10);
			}
			rmSync(join(out, '360p', 'seg_99999.m4s.tmp'));
			writeFileSync(join(out, '360p', 'index.m3u8'), playlist(12));
		});
		assert.ok(Buffer.concat(upload.written).equals(Buffer.concat([Buffer.from('init'), ...Array.from({ length: 12 }, (_, n) => Buffer.alloc(100, n))])));
		assert.equal(upload.state, 'complete');
		assert.deepEqual(readdirSync(join(out, '360p')), ['index.m3u8']);
		const text = readFileSync(join(out, '360p', 'index.m3u8'), 'utf8');
		assert.match(text, /#EXT-X-MAP:URI="stream.mp4",BYTERANGE="4@0"\n#EXTINF:6.000000,\n#EXT-X-BYTERANGE:100@4\nstream.mp4\n#EXTINF:6.000000,\n#EXT-X-BYTERANGE:100@104\nstream.mp4\n/);
	});

	it('pauses FFmpeg while the uploads are behind, so the disk does not fill', async () => {
		const upload = new FakeUpload(5);
		const signals: string[] = [];
		let paused = false;
		let most = 0;
		await pass(upload, async ({ onSpawn }) => {
			onSpawn({ kill: (s) => { signals.push(s); paused = s === 'SIGSTOP'; return true; } });
			writeFileSync(join(out, '360p', 'init_0.mp4'), 'init');
			for (let n = 0; n < 60; n++) {
				while (paused) await wait(1);
				write(n);
				most = Math.max(most, readdirSync(join(out, '360p')).length);
				await wait(1);
			}
			writeFileSync(join(out, '360p', 'index.m3u8'), playlist(60));
		}, { backlogBytes: 1000 });
		assert.ok(signals.includes('SIGSTOP') && signals.includes('SIGCONT'), signals.join());
		assert.ok(most < 40, `${most} segments waited`);
		assert.equal(upload.written.length, 61);
	});

	it('an upload that fails ends FFmpeg; FFmpeg that fails aborts the upload; a missing segment is an error', async () => {
		let ended = false;
		const failing = new FakeUpload(0, 2);
		await assert.rejects(pass(failing, async ({ signal }) => {
			writeFileSync(join(out, '360p', 'init_0.mp4'), 'init');
			for (let n = 0; n < 5; n++) write(n);
			await new Promise((_, reject) => signal.addEventListener('abort', () => { ended = true; reject(new Error('killed')); }));
		}), /storage/);
		assert.ok(ended);
		assert.equal(failing.state, 'aborted');
		const upload = new FakeUpload();
		await assert.rejects(pass(upload, async () => { throw new Error('ffmpeg exited 1'); }), /ffmpeg exited 1/);
		assert.equal(upload.state, 'aborted');
		assert.throws(() => singleFilePlaylist(playlist(3), { init: 4, segments: [100, 100] }), /2 segments, the playlist has 3/);
		assert.ok(existsSync(out));
	});

	it('leaves a segment without a styp as it is', () => assert.equal(bareSegment(Buffer.from('0000moof')).toString(), '0000moof'));
});
