/** What the admin and the 14-day rule know about an unfinished upload (lib/uploads/progress.ts). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cameBack, dropForgottenProgress, endProgress, forgetProgress, noteProgress, noteRefused, progressPage, readProgress, uploaderApp, type ProgressNote } from '../src/lib/uploads/progress';
import { SqliteD1 } from './search-sqlite-d1';

const T = Date.parse('2026-12-28T10:00:00.000Z');
const at = (s: number) => new Date(T + s * 1000);
const note = (over: Partial<ProgressNote> = {}): ProgressNote => ({ videoId: 'v1', uploadKey: 'k1', target: 'r2', fileSize: 1000, stored: 100, came: true, bytes: 100, ms: 2000, stopped: null, app: 'web', appVersion: '1.2', ...over });

describe('upload progress', () => {
	it('breaks add up, the last byte moves only with bytes, and another upload of the video starts again', async () => {
		const env = { SEARCH_DB: new SqliteD1() } as any;
		await noteProgress(env, note(), at(0));
		await noteProgress(env, note({ stored: 150, bytes: 50, ms: 1000, stopped: 'storage' }), at(10));
		await noteProgress(env, note({ stored: 150, came: false, bytes: 0, ms: 0, stopped: 'storage', app: null, appVersion: null }), at(100));
		assert.deepEqual({ ...(await readProgress(env, 'v1')) }, {
			video_id: 'v1', upload_key: 'k1', target: 'r2', file_size: 1000, stored: 150, timed_bytes: 150, timed_ms: 3000, started_at: at(0).toISOString(), last_byte_at: at(10).toISOString(),
			speed: 50, breaks: 2, last_break_at: at(100).toISOString(), stopped: 'storage', app: 'web', app_version: '1.2', ended_at: null, updated_at: at(100).toISOString(),
		});
		await noteProgress(env, note({ stored: 200, bytes: 50 }), at(110));
		assert.equal((await readProgress(env, 'v1'))?.stopped, null, 'it goes on');
		await noteProgress(env, note({ uploadKey: 'k2', stored: 0, came: false, bytes: 0, ms: 0 }), at(120));
		const again = await readProgress(env, 'v1');
		assert.deepEqual([again?.breaks, again?.last_break_at, again?.last_byte_at, again?.speed, again?.timed_bytes, again?.started_at], [0, null, null, null, 0, at(120).toISOString()]);
	});

	it('coming back counts once until the next piece, only for the upload it is of, and never makes a row', async () => {
		const env = { SEARCH_DB: new SqliteD1() } as any;
		const back = (uploadKey: string, s: number) => cameBack(env, { videoId: 'v1', uploadKey, stored: 120 }, at(s));
		const seen = async () => { const r = await readProgress(env, 'v1'); return [r?.breaks, r?.stopped, r?.stored, r?.last_break_at]; };
		await back('k1', 0);
		assert.equal(await readProgress(env, 'v1'), null);
		await noteProgress(env, note(), at(1));
		await back('other', 2);
		assert.deepEqual(await seen(), [0, null, 100, null]);
		for (const s of [10, 20, 30]) await back('k1', s);
		assert.deepEqual(await seen(), [1, 'interrupted', 120, at(10).toISOString()]);
		await noteProgress(env, note({ stored: 200, stopped: 'storage' }), at(40));
		await back('k1', 50);
		assert.deepEqual(await seen(), [2, 'storage', 200, at(40).toISOString()], 'our storage stopped it: known, not counted again');
		await noteProgress(env, note({ stored: 300 }), at(60));
		await noteRefused(env, 'v1', at(70));
		await back('k1', 80);
		assert.deepEqual(await seen(), [2, 'refused', 300, at(40).toISOString()]);
		await endProgress(env, 'v1', at(90));
		await noteRefused(env, 'v1', at(95));
		await back('k1', 99);
		assert.deepEqual((await seen()).slice(0, 3), [2, null, 1000]);
	});

	it('a finished upload stays for 14 days, whole and with no reason to have stopped', async () => {
		const env = { SEARCH_DB: new SqliteD1() } as any;
		await noteProgress(env, note({ stopped: 'interrupted' }), at(0));
		await endProgress(env, 'v1', at(60));
		await endProgress(env, 'v1', at(999));
		const row = await readProgress(env, 'v1');
		assert.deepEqual([row?.stored, row?.stopped, row?.breaks, row?.ended_at], [1000, null, 1, at(60).toISOString()]);
		await dropForgottenProgress(env, at(14 * 24 * 3600));
		assert.ok(await readProgress(env, 'v1'));
		await dropForgottenProgress(env, at(14 * 24 * 3600 + 61));
		assert.equal(await readProgress(env, 'v1'), null);
	});

	it('is listed newest first and goes when the upload does', async () => {
		const env = { SEARCH_DB: new SqliteD1() } as any;
		await noteProgress(env, note({ videoId: 'old' }), at(-61 * 24 * 3600));
		await noteProgress(env, note({ videoId: 'a' }), at(0));
		await noteProgress(env, note({ videoId: 'b' }), at(1));
		assert.deepEqual((await progressPage(env, { limit: 2 })).rows.map((r) => r.video_id), ['b', 'a']);
		await dropForgottenProgress(env, at(0));
		await forgetProgress(env, 'b');
		assert.deepEqual((await progressPage(env, { limit: 9 })).rows.map((r) => r.video_id), ['a']);
	});

	it('a database that fails or hangs never fails the upload', async () => {
		const failing = { prepare: () => ({ bind: () => ({ run: async () => { throw new Error('down'); } }) }) };
		await noteProgress({ SEARCH_DB: failing } as any, note());
		const hanging = { prepare: () => ({ bind: () => ({ run: () => new Promise(() => undefined) }) }) };
		const since = Date.now();
		await noteProgress({ SEARCH_DB: hanging } as any, note());
		assert.ok(Date.now() - since < 4000);
	});

	it('names the app by its own header, else the browser, else what the client calls itself; never an address', async () => {
		const of = (h: Record<string, string>) => uploaderApp(new Headers(h));
		assert.deepEqual(of({ 'X-AUN-Client': 'aun-ios/4.2 (ios 27)', 'User-Agent': 'x/1' }), { app: 'aun-ios/ios', appVersion: '4.2' });
		assert.deepEqual(of({ 'X-AUN-Client': 'aun-studio/2.9.0' }), { app: 'aun-studio', appVersion: '2.9.0' });
		assert.deepEqual(of({ 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0' }), { app: 'Firefox', appVersion: '140' });
		assert.deepEqual(of({ 'User-Agent': 'okhttp/4.12.0' }), { app: 'okhttp', appVersion: '4.12.0' });
		assert.deepEqual(of({ 'User-Agent': 'AlUmmahNowTools/1.0' }), { app: 'AlUmmahNowTools', appVersion: '1.0' });
		assert.deepEqual(of({}), { app: null, appVersion: null });
	});
});
