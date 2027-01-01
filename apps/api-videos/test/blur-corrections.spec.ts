/**
 * Corrections of the check for women (docs/features/blur-women.md §Corrections): who may ask and how often, who decides,
 * that the file becomes what was decided and a clear copy that has to go is gone, and that nothing stays of an erased one.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { blurPlay, clearPictureKey, shownPictureKey } from '@al-ummah/shared-types';
import { createBlurCorrectionsInternalRouter } from '../src/endpoints/media/blurCorrectionsInternal';
import {
	caseFor, correctionsAskedBy, decideCorrection, eraseCorrectionsOf, finishCorrections, listCorrections, readCorrection, recordLook, REQUESTS_A_DAY, REQUESTS_A_FILE, requestCorrection, UNDO_MS, undoDecision,
	type Decision,
} from '../src/lib/media/blur-corrections';
import { erasePicture } from '../src/lib/media/picture-blur';
import { deleteVideoSideRecords } from '../src/lib/videoSideRecords';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = 1_800_000_000_000;
const DAY = 24 * 3600 * 1000;
const REV = 'aaaaaaaa11111111';
const COPY = 'cccccccc11111111';
const PICTURE = '/a.jpg';
const OWNER = 'usr_owner';
const realFetch = globalThis.fetch;
let stored: Map<string, string>;
let purged: string[];
let cloudflare = 200;
beforeEach(() => {
	stored = new Map();
	purged = [];
	cloudflare = 200;
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const { pathname, hostname } = new URL(input);
		if (hostname === 'api.bunny.net') return new Response(null);
		if (hostname === 'api.cloudflare.com') {
			if (cloudflare !== 200) return new Response(null, { status: cloudflare });
			purged.push(init!.body as string);
			return Response.json({ success: true });
		}
		if (init?.method === 'DELETE') return new Response(null, { status: stored.delete(pathname) ? 200 : 404 });
		const file = stored.get(pathname);
		return file === undefined ? new Response(null, { status: 404 }) : new Response(file);
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

function setup(state: 'women' | 'none' | 'failed' | 'waiting' = 'women') {
	const db = new SqliteD1();
	const env = {
		videos: new MemoryBucket(), channels: new MemoryBucket(), global_settings: new MemoryBucket(), SEARCH_DB: db, MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(), MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net', MEDIA_SIGN_KEY: 'sign',
		image_storage_key: 'key', ZONE: 'zone', BUNNY_API_KEY: 'key', MEDIA_CDN_API_TOKEN: 'token', ENVIRONMENT: 'production',
	} as any;
	const private_ = state === 'women';
	db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, shown_rev, shown_ext, created_at, updated_at) VALUES (?, ?, ?, ?, 'jpg', ?, ?, 1, 1)").run(PICTURE, state, private_ ? 'private' : 'public', REV, private_ ? COPY : null, private_ ? 'jpg' : null);
	db.db.prepare('INSERT INTO image_owners (path, kind, owner_id, channel_id, created_at) VALUES (?, \'post_image\', ?, NULL, ?)').run(PICTURE, OWNER, '2026-12-01T00:00:00.000+00:00');
	if (private_) {
		env.MEDIA_PRIVATE.store.set(clearPictureKey({ clearRev: REV, ext: 'jpg' }), 'clear');
		env.MEDIA.store.set(shownPictureKey(COPY, 'jpg'), 'blurred');
	} else stored.set(`/zone${PICTURE}`, 'clear');
	const row = () => ({ ...(db.db.prepare('SELECT state, clear, shown_rev AS shown FROM picture_blur').get() as object) }) as { state: string; clear: string; shown: string | null };
	const one = () => ({ ...(db.db.prepare('SELECT * FROM blur_cases').get() as object) }) as Record<string, any>;
	const count = (table: string) => (db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
	const ask = (userId = OWNER, want: 'show' | 'blur' = 'show', now = NOW, subject = PICTURE) => requestCorrection(env, { kind: 'picture', subject, userId, want }, now);
	const decide = (id: string, decision: Decision, now = NOW, actorId = 'mod') => decideCorrection(env, { id, actorId, decision, version: one().version }, now);
	return { env, db, row, one, count, ask, decide };
}
const refused = (code: string) => (error: { code?: string }) => error.code === code;

describe('who may ask, and how often', () => {
	it("only the owner says that there is no woman in a picture; anybody says that one is not blurred", async () => {
		const { ask } = setup();
		await assert.rejects(ask('usr_other'), refused('not_owner'));
		assert.deepEqual(await ask(), { result: 'stored', blurred: false });
		assert.deepEqual(await ask(), { result: 'joined', blurred: false });
		await assert.rejects(ask('usr_other', 'blur'), refused('nothing_to_correct'));
		const shown = setup('none');
		assert.equal((await shown.ask('usr_other', 'blur')).result, 'stored');
		assert.equal(shown.row().state, 'none', 'a request about a picture changes nothing by itself');
	});
	it('an owner that was only guessed from a record is none', async () => {
		const { db, ask } = setup();
		db.db.prepare("UPDATE image_owners SET created_at = '2026-12-01T00:00:00.000Z'").run();
		await assert.rejects(ask(), refused('not_owner'));
	});
	it('one person has a limit a day, also for requests sent together', async () => {
		const { db, ask, count } = setup('none');
		const paths = Array.from({ length: REQUESTS_A_DAY + 3 }, (_, i) => `/p${i}.jpg`);
		paths.forEach((path, i) => db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'none', 'public', ?, 'jpg', 1, 1)").run(path, `bbbbbbbb0000000${i}`));
		const answers = await Promise.allSettled(paths.map((path) => ask('usr_x', 'blur', NOW, path)));
		assert.equal(answers.filter((a) => a.status === 'fulfilled').length, REQUESTS_A_DAY);
		assert.equal(count('blur_requests'), REQUESTS_A_DAY);
		await assert.rejects(ask('usr_x', 'blur', NOW), refused('too_many'));
		assert.equal((await ask('usr_x', 'blur', NOW + DAY + 1)).result, 'stored');
	});
	it('one picture keeps so many, and more bring nothing back into the list', async () => {
		const { ask, count, one, decide } = setup('none');
		for (let i = 0; i < REQUESTS_A_FILE; i++) await ask(`usr_${i}`, 'blur');
		await decide(one().id, 'keep');
		assert.deepEqual(await ask('usr_more', 'blur'), { result: 'joined', blurred: false });
		assert.equal(count('blur_requests'), REQUESTS_A_FILE);
		assert.equal(one().status, 'decided');
	});
	it("after a decision the owner can't ask for the same picture again", async () => {
		const { ask, one, decide, db } = setup();
		await ask();
		await decide(one().id, 'keep');
		db.db.prepare('DELETE FROM blur_requests').run();
		await assert.rejects(ask(), refused('already_decided'));
	});
});

describe('a decision about a picture', () => {
	it('no woman: everyone gets the picture, and the undo takes its clear copy away again', async () => {
		const { env, ask, one, row, decide } = setup();
		await ask();
		const { applied, version } = await decide(one().id, 'show');
		assert.equal(applied, 'done');
		const shown = row();
		assert.deepEqual([shown.state, shown.clear], ['none', 'private']);
		assert.ok(shown.shown && shown.shown !== COPY);
		assert.equal(new TextDecoder().decode(env.MEDIA.store.get(shownPictureKey(shown.shown!, 'jpg'))), 'clear');
		assert.deepEqual([one().kept_rev, one().drop_rev], [COPY, null]);

		assert.equal((await undoDecision(env, { id: one().id, actorId: 'mod2', version }, NOW + UNDO_MS)).applied, 'done');
		assert.deepEqual(row(), { state: 'women', clear: 'private', shown: COPY });
		assert.deepEqual([...env.MEDIA.store.keys()], [shownPictureKey(COPY, 'jpg')]);
		assert.ok(purged.some((body) => body.includes(shown.shown!)), 'its address is emptied from the cache');
		assert.deepEqual([one().status, one().decisions, one().kept_rev, one().drop_rev], ['open', 0, null, null]);
	});
	it('a woman was missed: the clear file leaves its public address, and there is no copy to show', async () => {
		const { env, ask, one, row, decide } = setup('none');
		await ask('usr_x', 'blur');
		await decide(one().id, 'blur');
		assert.deepEqual(row(), { state: 'women', clear: 'private', shown: null });
		assert.equal(stored.size, 0);
		assert.ok(env.MEDIA_PRIVATE.store.has(clearPictureKey({ clearRev: REV, ext: 'jpg' })));
	});
	it('nobody decides or looks at their own, or what they asked for themselves', async () => {
		const { env, ask, one, decide } = setup('none');
		await ask('usr_x', 'blur');
		for (const who of [OWNER, 'usr_x']) {
			await assert.rejects(decide(one().id, 'keep', NOW, who), refused('own'));
			await assert.rejects(recordLook(env, one().id, who), refused('own'));
		}
	});
	it('of two decisions at the same time one counts', async () => {
		const { ask, one, decide, count } = setup();
		await ask();
		const both = await Promise.allSettled([decide(one().id, 'show', NOW, 'mod1'), decide(one().id, 'keep', NOW, 'mod2')]);
		assert.deepEqual(both.map((a) => a.status).sort(), ['fulfilled', 'rejected']);
		assert.equal(count('blur_case_log'), 1);
	});
	it('the undo ends after ten minutes', async () => {
		const { env, ask, one, decide } = setup();
		await ask();
		const { version } = await decide(one().id, 'show');
		await assert.rejects(undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW + UNDO_MS + 1), refused('too_late'));
	});
	it('one that waits for its check is not decided', async () => {
		const { env, decide } = setup('waiting');
		await assert.rejects(decide(await caseFor(env, 'picture', PICTURE), 'show'), refused('nothing_to_correct'));
	});
	it('what fails is carried out later, and a clear copy that could not be removed is not forgotten', async () => {
		const { env, ask, one, row, decide } = setup();
		await ask();
		const { version } = await decide(one().id, 'show');
		const copy = row().shown!;
		cloudflare = 500;
		assert.equal((await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW + 1)).applied, 'due');
		assert.deepEqual(row(), { state: 'women', clear: 'private', shown: COPY });
		assert.equal(one().drop_rev, copy);
		assert.deepEqual(await finishCorrections(env, NOW + 2), { done: 0, left: 0 }, 'not before its time');
		cloudflare = 200;
		assert.deepEqual(await finishCorrections(env, NOW + 10 * 60_000), { done: 1, left: 0 });
		assert.equal(one().drop_rev, null);
	});
	it('a store that fails leaves the picture blurred until the next try', async () => {
		const { env, ask, one, row, decide } = setup();
		await ask();
		const put = env.MEDIA.put;
		env.MEDIA.put = async () => { throw new Error('away'); };
		assert.equal((await decide(one().id, 'show')).applied, 'due');
		assert.equal(row().state, 'women');
		env.MEDIA.put = put;
		assert.deepEqual(await finishCorrections(env, NOW + 10 * 60_000), { done: 1, left: 0 });
		assert.equal(row().state, 'none');
		assert.equal(env.MEDIA.store.size, 2, 'the picture and the blurred copy, nothing of the first try');
	});
});

describe('videos', () => {
	const veil = { rev: 'eeeeeeee11111111', access: 'priv' };
	const blurred = { rev: 'ffffffff11111111', access: 'priv' };
	async function withVideo(womenBlur: object = { of: REV, veil, result: 'none' }) {
		const s = setup();
		const video = videoFixture({ id: 'v1', userId: OWNER, uploadStatus: 'ready', isPublic: true, r2: { status: 'ready', rev: REV, access: 'priv' }, womenBlur }) as any;
		await s.env.videos.put('v1', JSON.stringify(video));
		const read = async () => JSON.parse(await (await s.env.videos.get('v1')).text());
		const report = (userId: string, now = NOW) => requestCorrection(s.env, { kind: 'video', subject: 'v1', userId, want: 'blur' }, now);
		return { ...s, video, read, report };
	}
	it('a decision is written to the record; people one by one wait for a new version', async () => {
		const { env, read, decide, one } = await withVideo();
		const id = await caseFor(env, 'video', 'v1');
		assert.equal((await decide(id, 'blur')).applied, 'done');
		assert.equal((await read()).womenBlur.result, undefined);
		assert.notEqual(blurPlay(await read()).play, 'clear');
		await decide(id, 'show');
		assert.equal((await read()).womenBlur.result, 'none');
		const people = { people: [{ n: 1, show: true }], missed: [{ atMs: 5, box: [0, 0, 0.5, 0.5] as [number, number, number, number] }] };
		assert.equal((await decideCorrection(env, { id, actorId: 'mod', decision: 'people', version: one().version, people }, NOW)).applied, 'waits');
		assert.deepEqual(JSON.parse(one().target_json).people, people);
	});
	it('a woman who was missed: the first report blurs the whole video until somebody decides, and `keep` takes that back', async () => {
		const { env, report, read, decide, one } = await withVideo({ of: REV, veil, result: 'women', blurred });
		assert.equal(blurPlay(await read()).play, 'blurred');
		assert.deepEqual(await report('a'), { result: 'stored', blurred: true });
		assert.equal(blurPlay(await read()).play, 'veil');
		await assert.rejects(report('b'), refused('nothing_to_correct'));
		await decide(one().id, 'keep');
		assert.equal(blurPlay(await read()).play, 'blurred');
		assert.deepEqual(await report('b'), { result: 'stored', blurred: false });
		assert.equal(blurPlay(await read()).play, 'blurred');
		assert.equal((await listCorrections(env, 'open')).items.length, 1);
	});
	it('without a whole-picture blur a report takes nothing off the air', async () => {
		const { report, read } = await withVideo({ of: REV, result: 'none' });
		assert.deepEqual(await report('a'), { result: 'stored', blurred: false });
		assert.equal(blurPlay(await read()).play, 'clear');
	});
	it('after a decision a report only joins the list', async () => {
		const { env, report, read, decide } = await withVideo();
		await decide(await caseFor(env, 'video', 'v1'), 'show');
		const before = JSON.stringify((await read()).womenBlur);
		for (const user of ['a', 'b', 'c']) assert.deepEqual(await report(user), { result: 'stored', blurred: false });
		assert.equal(JSON.stringify((await read()).womenBlur), before);
	});
	it('a new file starts again, and a decision about the old one changes nothing', async () => {
		const { env, video, decide, one, read } = await withVideo();
		const id = await caseFor(env, 'video', 'v1');
		await env.videos.put('v1', JSON.stringify({ ...video, womenBlur: { of: 'bbbbbbbb22222222' } }));
		await assert.rejects(decide(id, 'show'), refused('changed'));
		assert.equal(await caseFor(env, 'video', 'v1'), id);
		assert.deepEqual([one().of_rev, one().decisions], ['bbbbbbbb22222222', 0]);
		assert.equal((await read()).womenBlur.result, undefined);
	});
	it('a deleted video takes its case along', async () => {
		const { env, report, count } = await withVideo();
		await report('a');
		await deleteVideoSideRecords(env, 'v1', null);
		assert.deepEqual(['blur_cases', 'blur_requests', 'blur_case_log'].map(count), [0, 0, 0]);
	});
});

describe('erasing', () => {
	it('a picture takes its case along, with the blurred copy that was kept', async () => {
		const { env, ask, one, decide, count } = setup();
		await ask();
		await decide(one().id, 'show');
		await erasePicture(env, PICTURE);
		assert.deepEqual(['picture_blur', 'blur_cases', 'blur_requests', 'blur_case_log'].map(count), [0, 0, 0, 0]);
		assert.equal(env.MEDIA.store.size + env.MEDIA_PRIVATE.store.size, 0);
	});
	it('an account: its requests go, its decisions stay without its name', async () => {
		const { env, db, ask, one, decide, count } = setup();
		await ask();
		await recordLook(env, one().id, 'mod', NOW);
		await decide(one().id, 'keep');
		assert.deepEqual(await correctionsAskedBy(db as never, OWNER), [{ kind: 'picture', subject: PICTURE, want: 'show', createdAt: new Date(NOW).toISOString() }]);
		assert.equal(await eraseCorrectionsOf(db as never, OWNER), 1);
		await eraseCorrectionsOf(db as never, 'mod');
		assert.equal(count('blur_requests'), 0);
		assert.equal(one().decided_by, 'deleted-user');
		assert.deepEqual((await readCorrection(env, one().id)).log.map((l) => [l.action, l.actorId]), [['looked', 'deleted-user'], ['keep', 'deleted-user']]);
	});
});

describe('the internal routes', () => {
	const post = (body: object) => ({ method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
	it('list, look and decide; a look is written down, and nobody is told who asked', async () => {
		const { env, ask, one, row } = setup();
		await ask();
		const app = createBlurCorrectionsInternalRouter();
		const call = async (path: string, init?: RequestInit) => {
			const res = await app.request(path, init, env);
			return { status: res.status, text: await res.clone().text(), body: (await res.json()) as any };
		};
		const list = await call('/?status=open');
		assert.deepEqual([list.body.result.items.length, list.body.result.items[0].byOwner, list.body.result.cursor], [1, true, null]);
		const id = one().id;
		assert.ok(!(await call(`/${id}`)).text.includes(OWNER));
		const look = await call(`/${id}/look`, post({ actorId: 'mod' }));
		assert.match(look.body.result.url, /^https:\/\/media\.qa\.alummahnow\.net\//);
		assert.deepEqual((await readCorrection(env, id)).log.map((l) => l.action), ['looked']);
		assert.equal((await call(`/${id}/decision`, post({ actorId: 'mod', decision: 'people', version: 2 }))).status, 400);
		const stale = await call(`/${id}/decision`, post({ actorId: 'mod', decision: 'show', version: 99 }));
		assert.deepEqual([stale.status, stale.body.reason], [409, 'changed']);
		assert.equal((await call(`/${id}/decision`, post({ actorId: 'mod', decision: 'show', version: one().version }))).status, 200);
		assert.equal(row().state, 'none');
		assert.equal((await call('/nobody')).status, 404);
	});
	it('the list goes on where a page ended', async () => {
		const { env, db } = setup('none');
		for (let i = 0; i < 35; i++) {
			db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'none', 'public', ?, 'jpg', 1, 1)").run(`/p${i}.jpg`, `dddddddd000000${10 + i}`);
			await requestCorrection(env, { kind: 'picture', subject: `/p${i}.jpg`, userId: `u${i}`, want: 'blur' }, NOW);
		}
		const first = await listCorrections(env, 'open');
		const second = await listCorrections(env, 'open', first.next!);
		assert.equal(new Set([...first.items, ...second.items].map((i) => i.id)).size, 35);
		assert.equal(second.next, null);
	});
	it('what is under a takedown is shown to nobody here', async () => {
		const { env, db, ask, one } = setup();
		await ask();
		const id = one().id;
		db.db.prepare("INSERT INTO admin_jobs (id, kind, target_kind, target_id, status, actor_id, created_at, updated_at) VALUES ('j1', 'csam.contain', 'user', ?, 'running', 'admin', 'x', 'x')").run(OWNER);
		assert.deepEqual((await listCorrections(env, 'open')).items, []);
		await assert.rejects(readCorrection(env, id), refused('not_found'));
		await assert.rejects(recordLook(env, id, 'mod'), refused('not_found'));
		await assert.rejects(decideCorrection(env, { id, actorId: 'mod', decision: 'show', version: one().version }, NOW), refused('not_found'));
		await assert.rejects(ask('usr_other'), refused('not_found'));
	});
});
