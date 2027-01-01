/**
 * Corrections of the check for women (docs/features/blur-women.md §Corrections): who may ask and how often, who decides,
 * that the file becomes what was decided and a clear copy that has to go is gone, and that nothing stays of an erased one.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { blurPlay, clearPictureKey, forgetFeatureSwitches, shownPictureKey, writeFeatureSwitch } from '@al-ummah/shared-types';
import { forgetBlurWomen } from '../src/lib/blur-women';
import { createBlurCorrectionsInternalRouter } from '../src/endpoints/media/blurCorrectionsInternal';
import {
	BLURS_A_DAY, caseFor, correctionsAskedBy, decideCorrection, eraseCorrectionsOf, finishCorrections, listCorrections, readCorrection, recordLook, REQUESTS_A_DAY, REQUESTS_A_FILE, requestCorrection, saveVideoCheck, UNDO_MS, undoDecision,
	type Decision,
} from '../src/lib/media/blur-corrections';
import { erasePicture, storedUrls } from '../src/lib/media/picture-blur';
import { reportPictureTrouble, savePictureResult } from '../src/lib/media/picture-check';
import { eraseRunUserData } from '../src/lib/privacy/run-user-erase';
import { OperationBudget } from '../src/lib/privacy/scan';
import { collectUserData, eraseUserData } from '../src/lib/privacy/user-data';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { deleteVideoSideRecords } from '../src/lib/videoSideRecords';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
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

async function setSwitch(env: any, enabled: boolean, expectedVersion = 0) {
	await writeFeatureSwitch(env, { key: 'blurWomen', enabled, expectedVersion, actorId: 'usr_admin1', currentStored: !enabled });
	forgetFeatureSwitches();
	forgetBlurWomen();
}
/** Runs `meanwhile` once, while this bucket stores something. */
function during(bucket: any, meanwhile: () => Promise<unknown>, when: 'before' | 'after' = 'before') {
	const put = bucket.put.bind(bucket);
	bucket.put = async (...args: unknown[]) => {
		bucket.put = put;
		if (when === 'before') await meanwhile();
		const done = await put(...args);
		if (when === 'after') await meanwhile();
		return done;
	};
}

async function setup(state: 'women' | 'none' | 'failed' | 'waiting' = 'women') {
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
	forgetFeatureSwitches();
	forgetBlurWomen();
	await setSwitch(env, true);
	const row = () => ({ ...(db.db.prepare('SELECT state, clear, shown_rev AS shown FROM picture_blur').get() as object) }) as { state: string; clear: string; shown: string | null };
	const one = () => ({ ...(db.db.prepare('SELECT * FROM blur_cases').get() as object) }) as Record<string, any>;
	const count = (table: string) => (db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
	const ask = (userId = OWNER, want: 'show' | 'blur' = 'show', now = NOW, subject = PICTURE) => requestCorrection(env, { kind: 'picture', subject, userId, want }, now);
	const decide = (id: string, decision: Decision, now = NOW, actorId = 'mod') => decideCorrection(env, { id, actorId, decision, version: one().version }, now);
	const takedown = (kind: string, id: string) => db.db.prepare("INSERT INTO admin_jobs (id, kind, target_kind, target_id, status, actor_id, created_at, updated_at) VALUES ('j1', 'csam.contain', ?, ?, 'running', 'admin', 'x', 'x')").run(kind, id);
	return { env, db, row, one, count, ask, decide, takedown };
}
const refused = (code: string) => (error: { code?: string }) => error.code === code;

describe('who may ask, and how often', () => {
	it("only the owner says that there is no woman in a picture; anybody says that one is not blurred", async () => {
		const { ask } = await setup();
		await assert.rejects(ask('usr_other'), refused('not_owner'));
		assert.deepEqual(await ask(), { result: 'stored', blurred: false });
		assert.deepEqual(await ask(), { result: 'joined', blurred: false });
		await assert.rejects(ask('usr_other', 'blur'), refused('nothing_to_correct'));
		const shown = await setup('none');
		assert.equal((await shown.ask('usr_other', 'blur')).result, 'stored');
		assert.equal(shown.row().state, 'none', 'a request about a picture changes nothing by itself');
	});
	it('an owner that was only guessed from a record is none', async () => {
		const { db, ask } = await setup();
		db.db.prepare("UPDATE image_owners SET created_at = '2026-12-01T00:00:00.000Z'").run();
		await assert.rejects(ask(), refused('not_owner'));
	});
	it('the owner of the channel may ask; nobody of it may decide, and neither may an owner that was only guessed', async () => {
		const { env, db, ask, decide } = await setup();
		db.db.prepare("UPDATE image_owners SET channel_id = 'ch1', created_at = '2026-12-01T00:00:00.000Z'").run();
		await env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'usr_boss', members: [{ userId: 'usr_editor', role: 'editor' }] }));
		const id = await caseFor(env, 'picture', PICTURE);
		for (const who of [OWNER, 'usr_boss', 'usr_editor']) await assert.rejects(decide(id, 'show', NOW, who), refused('own'), who);
		await assert.rejects(ask(OWNER), refused('not_owner'));
		await assert.rejects(ask('usr_editor'), refused('not_owner'));
		assert.equal((await ask('usr_boss')).result, 'stored');
	});
	it("the owner may ask once more when somebody else's report had the picture blurred", async () => {
		const { ask, one, decide } = await setup('none');
		await ask('usr_x', 'blur');
		await decide(one().id, 'blur');
		assert.equal((await ask()).result, 'stored');
		await decide(one().id, 'blur');
		assert.equal((await ask()).result, 'joined', 'once');
		await decide(one().id, 'show');
		await decide(one().id, 'blur', NOW, 'mod2');
	});
	it('a `keep` after that does not take the owner this one time, and neither does its undo', async () => {
		const { env, ask, one, decide } = await setup('none');
		await ask('usr_x', 'blur');
		await decide(one().id, 'blur');
		const { version } = await decide(one().id, 'keep');
		await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW);
		assert.equal(one().appeal, 1);
		await decide(one().id, 'keep');
		assert.equal((await ask()).result, 'stored');
	});
	it('one person has a limit a day, also for requests sent together', async () => {
		const { db, ask, count } = await setup('none');
		const paths = Array.from({ length: REQUESTS_A_DAY + 3 }, (_, i) => `/p${i}.jpg`);
		paths.forEach((path, i) => db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'none', 'public', ?, 'jpg', 1, 1)").run(path, `bbbbbbbb0000000${i}`));
		const answers = await Promise.allSettled(paths.map((path) => ask('usr_x', 'blur', NOW, path)));
		assert.equal(answers.filter((a) => a.status === 'fulfilled').length, REQUESTS_A_DAY);
		assert.equal(count('blur_requests'), REQUESTS_A_DAY);
		assert.equal(count('blur_cases'), REQUESTS_A_DAY, 'no case without a request');
		await assert.rejects(ask('usr_x', 'blur', NOW), refused('too_many'));
		assert.equal((await ask('usr_x', 'blur', NOW + DAY + 1)).result, 'stored');
	});
	it('one picture keeps so many until somebody decides; the next one after that is heard again', async () => {
		const { ask, count, one, decide } = await setup('none');
		for (let i = 0; i < REQUESTS_A_FILE; i++) await ask(`usr_${i}`, 'blur');
		assert.deepEqual(await ask('usr_more', 'blur'), { result: 'joined', blurred: false });
		await decide(one().id, 'keep');
		assert.deepEqual(await ask('usr_0', 'blur', NOW + 1), { result: 'joined', blurred: false });
		assert.equal(one().status, 'decided');
		assert.deepEqual(await ask('usr_more', 'blur', NOW + 1), { result: 'stored', blurred: false });
		assert.equal(count('blur_requests'), REQUESTS_A_FILE + 1);
		assert.equal(one().status, 'open');
	});
	it("after a decision the owner can't ask for the same picture again", async () => {
		const { ask, one, decide, db } = await setup();
		await ask();
		await decide(one().id, 'keep');
		db.db.prepare('DELETE FROM blur_requests').run();
		await assert.rejects(ask(), refused('already_decided'));
	});
});

describe('a decision about a picture', () => {
	it('no woman: everyone gets the picture, and the undo takes its clear copy away again', async () => {
		const { env, ask, one, row, decide } = await setup();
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
		const { env, ask, one, row, decide } = await setup('none');
		await ask('usr_x', 'blur');
		await decide(one().id, 'blur');
		assert.deepEqual(row(), { state: 'women', clear: 'private', shown: null });
		assert.equal(stored.size, 0);
		assert.ok(env.MEDIA_PRIVATE.store.has(clearPictureKey({ clearRev: REV, ext: 'jpg' })));
	});
	it('nobody decides or looks at their own, or what they asked for themselves', async () => {
		const { env, ask, one, decide } = await setup('none');
		await ask('usr_x', 'blur');
		for (const who of [OWNER, 'usr_x']) {
			await assert.rejects(decide(one().id, 'keep', NOW, who), refused('own'));
			await assert.rejects(recordLook(env, one().id, who), refused('own'));
		}
	});
	it('of two decisions at the same time one counts', async () => {
		const { ask, one, decide, count } = await setup();
		await ask();
		const both = await Promise.allSettled([decide(one().id, 'show', NOW, 'mod1'), decide(one().id, 'keep', NOW, 'mod2')]);
		assert.deepEqual(both.map((a) => a.status).sort(), ['fulfilled', 'rejected']);
		assert.equal(count('blur_case_log'), 1);
	});
	it('an undo while the decision is carried out wins: the picture stays blurred, and no clear copy is left', async () => {
		const { env, ask, one, row, decide } = await setup();
		await ask();
		during(env.MEDIA, () => undoDecision(env, { id: one().id, actorId: 'mod2', version: one().version }, NOW));
		await decide(one().id, 'show');
		assert.deepEqual(row(), { state: 'women', clear: 'private', shown: COPY });
		assert.deepEqual([...env.MEDIA.store.keys()], [shownPictureKey(COPY, 'jpg')]);
		assert.deepEqual([one().status, one().apply, one().drop_rev, one().claim], ['open', 'done', null, null]);
	});
	it('the cron beside it takes nothing away, also when the first one is slower than its claim', async () => {
		for (const later of [0, 60_000, 10 * 60_000]) {
			const { env, ask, one, row, decide } = await setup();
			await ask();
			during(env.MEDIA, () => finishCorrections(env, NOW + later), 'after');
			await decide(one().id, 'show');
			await finishCorrections(env, NOW + 60 * 60_000);
			assert.equal(row().state, 'none');
			assert.ok(env.MEDIA.store.has(shownPictureKey(row().shown!, 'jpg')), `its file is there (${later})`);
			assert.equal(env.MEDIA.store.size, 2);
			assert.deepEqual([one().apply, one().claim, one().drop_rev], ['done', null, null]);
		}
	});
	it('one that is slower than its claim changes nothing once the undo was carried out by another', async () => {
		for (const [state, decision] of [['none', 'blur'], ['women', 'show']] as const) {
			const { env, ask, one, row, decide } = await setup(state);
			await ask(state === 'none' ? 'usr_x' : OWNER, decision);
			const before = row();
			during(state === 'none' ? env.MEDIA_PRIVATE : env.MEDIA, async () => {
				await undoDecision(env, { id: one().id, actorId: 'mod2', version: one().version }, NOW);
				assert.equal((await finishCorrections(env, NOW + 10 * 60_000)).done, 1);
			});
			await decide(one().id, decision);
			assert.deepEqual(row(), before);
			assert.equal(env.MEDIA.store.size, state === 'none' ? 0 : 1);
			assert.equal(stored.size, state === 'none' ? 1 : 0, 'the public file of a picture without a woman stays');
			stored.clear();
		}
	});
	const privateKey = clearPictureKey({ clearRev: REV, ext: 'jpg' });
	it('of two at the same decision the slower one never takes the private original', async () => {
		const { env, db, ask, one, row, decide } = await setup('none');
		await ask('usr_x', 'blur');
		// The claim goes to another one, who has not written yet when the first one's write fails
		during(env.MEDIA_PRIVATE, async () => db.db.prepare("UPDATE blur_cases SET claim = 'other', claim_until = 0").run(), 'after');
		const remove = env.MEDIA_PRIVATE.delete.bind(env.MEDIA_PRIVATE);
		env.MEDIA_PRIVATE.delete = async (key: string) => { await finishCorrections(env, NOW + 10 * 60_000); return remove(key); };
		await decide(one().id, 'blur');
		await finishCorrections(env, NOW + 60 * 60_000);
		assert.deepEqual([row().state, row().clear, stored.size], ['women', 'private', 0]);
		assert.ok(env.MEDIA_PRIVATE.store.has(privateKey), 'an original is left');
	});
	it("a check's answer that comes too late leaves the private original as well", async () => {
		const { env, db } = await setup('waiting');
		during(env.MEDIA_PRIVATE, async () => db.db.prepare("UPDATE picture_blur SET state = 'none', shown_rev = NULL").run(), 'after');
		assert.equal(await savePictureResult(env, REV, { result: 'women', bytes: new TextEncoder().encode('blurred').buffer as ArrayBuffer, ext: 'jpg' }, NOW), false);
		assert.ok(env.MEDIA_PRIVATE.store.has(privateKey));
		await erasePicture(env, PICTURE);
		assert.equal(env.MEDIA_PRIVATE.store.size, 0, 'it goes with the picture');
	});
	it('a clear copy is not deleted while no original is there, and the admin is told when it goes on', async () => {
		const { env, ask, one, decide } = await setup();
		await ask();
		await decide(one().id, 'show');
		env.MEDIA_PRIVATE.store.clear();
		assert.equal((await decide(one().id, 'blur')).applied, 'due');
		assert.ok(env.MEDIA.store.has(shownPictureKey(one().drop_rev, 'jpg')));
		assert.equal((await reportPictureTrouble(env, undefined)).undone, 0);
		for (let i = 1; i < 6; i++) await finishCorrections(env, NOW + i * 2 * 60 * 60_000);
		assert.equal((await reportPictureTrouble(env, undefined)).undone, 1);
	});
	it('a claim counts from when it is made, not from when the run began', async () => {
		const { env, db, ask, one, decide } = await setup();
		await ask();
		const { now } = Date;
		during(env.MEDIA, async () => {
			Date.now = () => now() + 5 * 60_000;
			throw new Error('slow');
		});
		try {
			await decide(one().id, 'show');
			db.db.prepare('UPDATE blur_cases SET next_at = 0').run();
			Date.now = now;
			const first = db.db.prepare("INSERT INTO blur_cases (id, kind, subject, source, of_rev, apply, target_json, next_at, created_at, updated_at) SELECT 'first', kind, '/b.jpg', 'x', 'x', 'due', target_json, -1, 1, 1 FROM blur_cases");
			first.run();
			db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES ('/b.jpg', 'women', 'private', 'x', 'jpg', 1, 1)").run();
			const get = env.MEDIA_PRIVATE.get.bind(env.MEDIA_PRIVATE);
			env.MEDIA_PRIVATE.get = async (key: string) => { Date.now = () => now() + 5 * 60_000; return get(key); };
			let until = 0;
			during(env.MEDIA, async () => { until = one().claim_until || (db.db.prepare('SELECT MAX(claim_until) AS n FROM blur_cases WHERE claim IS NOT NULL').get() as { n: number }).n; });
			await finishCorrections(env, NOW);
			assert.ok(until > NOW + 6 * 60_000, `${until - NOW}`);
		} finally {
			Date.now = now;
		}
	});
	it('one that dies at the work is counted, and does not stay the first in the queue', async () => {
		const { env, ask, one, decide } = await setup();
		await ask();
		const { batch } = env.SEARCH_DB;
		during(env.MEDIA, async () => { env.SEARCH_DB.batch = async () => { throw new Error('dead'); }; });
		await decide(one().id, 'show').catch(() => undefined);
		env.SEARCH_DB.batch = batch;
		assert.deepEqual([one().tries, one().apply], [1, 'due']);
		const first = one().next_at;
		during(env.MEDIA, async () => { env.SEARCH_DB.batch = async () => { throw new Error('dead'); }; });
		await finishCorrections(env, first).catch(() => undefined);
		env.SEARCH_DB.batch = batch;
		assert.equal(one().tries, 2);
		assert.ok(one().next_at - first >= 4 * 60_000);
	});
	it('a clear copy that had to go goes during a takedown too', async () => {
		const { env, ask, one, row, decide, takedown } = await setup();
		await ask();
		const { version } = await decide(one().id, 'show');
		cloudflare = 500;
		await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW);
		cloudflare = 200;
		takedown('user', OWNER);
		await finishCorrections(env, NOW + 10 * 60_000);
		assert.deepEqual([one().drop_rev, one().apply, one().tries, row().state], [null, 'due', 0, 'women']);
		assert.deepEqual([...env.MEDIA.store.keys()], [shownPictureKey(COPY, 'jpg')]);
	});
	it('a picture nobody knows the uploader of is held by its path, and a cover with its video', async () => {
		const { env, db } = await setup();
		db.db.prepare('DELETE FROM image_owners').run();
		const id = await caseFor(env, 'picture', PICTURE);
		db.db.prepare("INSERT INTO admin_jobs (id, kind, target_kind, target_id, params, status, actor_id, created_at, updated_at) VALUES ('j1', 'csam.contain', 'case', 'c', ?, 'running', 'admin', 'x', 'x')").run(JSON.stringify({ resolution: { kind: 'post_image', imagePath: PICTURE } }));
		await assert.rejects(recordLook(env, id, 'mod'), refused('not_found'));
		const cover = '/pub/thumbs/v1/c.jpg';
		db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'women', 'private', 'eeeeeeee99999999', 'jpg', 1, 1)").run(cover);
		await env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', userId: OWNER })));
		const coverCase = await caseFor(env, 'picture', cover);
		await env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', userId: OWNER, isDeleted: true } as never)));
		await assert.rejects(recordLook(env, coverCase, 'mod'), refused('not_found'));
	});
	it('a takedown that opens before a decision is carried out stops it', async () => {
		const { env, ask, one, row, decide, takedown, db } = await setup();
		await ask();
		during(env.MEDIA, async () => { throw new Error('away'); });
		assert.equal((await decide(one().id, 'show')).applied, 'due');
		takedown('user', OWNER);
		assert.deepEqual(await finishCorrections(env, NOW + 10 * 60_000), { done: 0, left: 1 });
		assert.equal(row().state, 'women');
		assert.equal(env.MEDIA.store.size, 1);
		db.db.prepare("UPDATE admin_jobs SET status = 'succeeded'").run();
		assert.deepEqual(await finishCorrections(env, NOW + 2 * 60 * 60_000), { done: 1, left: 0 });
	});
	it('a picture that is erased meanwhile leaves nothing behind', async () => {
		const shown = await setup();
		await shown.ask();
		during(shown.env.MEDIA, () => erasePicture(shown.env, PICTURE));
		await shown.decide(shown.one().id, 'show');
		const blurred = await setup('none');
		await blurred.ask('usr_x', 'blur');
		during(blurred.env.MEDIA_PRIVATE, () => erasePicture(blurred.env, PICTURE));
		await blurred.decide(blurred.one().id, 'blur');
		for (const { env, count } of [shown, blurred]) assert.deepEqual([env.MEDIA.store.size, env.MEDIA_PRIVATE.store.size, count('picture_blur'), count('blur_cases')], [0, 0, 0, 0]);
	});
	it('the public file stays until the private one is stored whole', async () => {
		const { env, ask, one, row, decide } = await setup('none');
		await ask('usr_x', 'blur');
		env.MEDIA_PRIVATE.head = async () => ({ size: 1 });
		assert.equal((await decide(one().id, 'blur')).applied, 'due');
		assert.deepEqual([row().state, row().clear, stored.size], ['none', 'public', 1]);
	});
	it('the undo goes with the decision: a request since then does not take it away, another version does', async () => {
		const { env, db, ask, one, row, decide } = await setup('none');
		await ask('usr_x', 'blur');
		const { version } = await decide(one().id, 'keep');
		await ask('usr_y', 'blur');
		for (const wrong of [version - 1, one().version + 1]) await assert.rejects(undoDecision(env, { id: one().id, actorId: 'mod', version: wrong }, NOW), refused('changed'));
		await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW);
		assert.deepEqual([one().decisions, one().decision, row().state], [0, null, 'none']);
		await assert.rejects(undoDecision(env, { id: one().id, actorId: 'mod', version: one().version }, NOW), refused('changed'));
		assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM blur_case_log WHERE action = 'undone'").get() as { n: number }).n, 1);
	});
	it('while the switch is off nobody asks or decides, and only a clear copy that had to go still goes', async () => {
		const { env, ask, one, row, decide } = await setup();
		await ask();
		const { version } = await decide(one().id, 'show');
		cloudflare = 500;
		await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW);
		cloudflare = 200;
		const next = await decide(one().id, 'show', NOW + 1);
		assert.equal(next.applied, 'done');
		cloudflare = 500;
		await undoDecision(env, { id: one().id, actorId: 'mod', version: next.version }, NOW + 2);
		cloudflare = 200;
		assert.ok(one().drop_rev);
		await setSwitch(env, false, 1);
		await finishCorrections(env, NOW + 10 * 60_000);
		assert.deepEqual([one().drop_rev, one().apply, row().state], [null, 'due', 'women']);
		await assert.rejects(decide(one().id, 'show'), refused('off'));
		await assert.rejects(ask(), refused('off'));
		await assert.rejects(undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW), refused('off'));
	});
	it('the address of the copy before is still known', async () => {
		const { env, db, ask, one, decide } = await setup();
		await ask();
		await decide(one().id, 'show');
		const { prepare } = env.SEARCH_DB;
		const asked: string[] = [];
		env.SEARCH_DB.prepare = function (sql: string) { asked.push(sql); return prepare.call(this, sql); };
		await storedUrls(env, [COPY], env.MEDIA_PUBLIC_HOST, 'https://images.test');
		const plan = (db.db.prepare(`EXPLAIN QUERY PLAN ${asked.find((sql) => sql.includes('blur_cases'))}`).all('[]') as { detail: string }[]).map((r) => r.detail).join();
		assert.match(plan, /idx_blur_cases_kept.*idx_blur_cases_drop/);
		assert.equal((await storedUrls(env, [COPY], env.MEDIA_PUBLIC_HOST, 'https://images.test')).get(COPY), `https://images.test${PICTURE}`);
	});
	it('the undo ends after ten minutes', async () => {
		const { env, ask, one, decide } = await setup();
		await ask();
		const { version } = await decide(one().id, 'show');
		await assert.rejects(undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW + UNDO_MS + 1), refused('too_late'));
	});
	it('one that waits for its check is not decided', async () => {
		const { env, decide } = await setup('waiting');
		await assert.rejects(decide(await caseFor(env, 'picture', PICTURE), 'show'), refused('nothing_to_correct'));
	});
	it('what fails is carried out later, and a clear copy that could not be removed is not forgotten', async () => {
		const { env, ask, one, row, decide } = await setup();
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
		const { env, ask, one, row, decide } = await setup();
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
	async function withVideo(womenBlur: object = { of: REV, veil, result: 'none' }, more: object = {}) {
		const s = await setup();
		const video = videoFixture({ id: 'v1', userId: OWNER, uploadStatus: 'ready', isPublic: true, r2: { status: 'ready', rev: REV, access: 'priv' }, womenBlur, ...more }) as any;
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
		await env.videos.put('v1', JSON.stringify({ ...video, uploadRound: 1, womenBlur: { of: 'bbbbbbbb22222222' } }));
		await assert.rejects(decide(id, 'show'), refused('changed'));
		assert.equal(await caseFor(env, 'video', 'v1'), id);
		assert.deepEqual([one().of_rev, one().decisions], ['bbbbbbbb22222222', 0]);
		assert.equal((await read()).womenBlur.result, undefined);
	});
	it('a new encode of the same file keeps what was asked and decided', async () => {
		const { env, video, decide, one, report, read } = await withVideo({ of: REV, veil, result: 'women', blurred });
		await report('a');
		await decide(one().id, 'keep');
		const next = { of: 'bbbbbbbb22222222', veil, result: 'women', blurred };
		await env.videos.put('v1', JSON.stringify({ ...video, r2: { ...video.r2, rev: next.of }, womenBlur: next }));
		assert.deepEqual(await report('a'), { result: 'joined', blurred: false });
		assert.deepEqual(await report('b'), { result: 'stored', blurred: false });
		assert.equal(blurPlay(await read()).play, 'blurred');
		assert.deepEqual([one().of_rev, one().decisions, one().decision, one().apply], [next.of, 1, 'keep', 'moot']);
		assert.ok((await decide(one().id, 'blur')).applied === 'done', 'and it can be decided about');
	});
	it('a report that is carried out while somebody decides does not win', async () => {
		const { env, one, decide, report, read } = await withVideo({ of: REV, veil, result: 'none' });
		during(env.videos, () => decide(one().id, 'show'));
		await report('a');
		assert.equal(blurPlay(await read()).play, 'clear');
		assert.deepEqual([one().apply, one().claim], ['done', null]);
	});
	it("`keep` after somebody confirmed the blur leaves it, and a newer answer of the check is not overwritten", async () => {
		const confirmed = await withVideo({ of: REV, veil, result: 'none' });
		await confirmed.report('a');
		await confirmed.decide(confirmed.one().id, 'blur');
		await confirmed.decide(confirmed.one().id, 'keep');
		assert.equal(blurPlay(await confirmed.read()).play, 'veil');

		const newer = await withVideo({ of: REV, veil, result: 'none' });
		await newer.report('a');
		await newer.env.videos.put('v1', JSON.stringify({ ...(await newer.read()), womenBlur: { of: REV, veil, result: 'women', blurred } }));
		await newer.decide(newer.one().id, 'keep');
		assert.equal(blurPlay(await newer.read()).play, 'blurred');
	});
	it('a decision and its undo never bring back an older place of the versions', async () => {
		const { env, one, decide, read } = await withVideo({ of: REV, veil, result: 'women', blurred });
		const { version } = await decide(await caseFor(env, 'video', 'v1'), 'show');
		const now = await read();
		const { decided, ...saved } = now.womenBlur;
		assert.deepEqual(saved, { of: REV, veil, blurred, result: 'none' });
		assert.equal(decided, version);
		now.womenBlur.blurred.access = 'pub';
		await env.videos.put('v1', JSON.stringify(now));
		await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW);
		assert.deepEqual((await read()).womenBlur, { of: REV, veil, blurred: { ...blurred, access: 'pub' }, result: 'women', decided: version + 1 });
	});
	it('twenty who say there is no woman take no place of one who says she is not blurred', async () => {
		const { env, report, count } = await withVideo({ of: REV, veil, result: 'women', blurred });
		for (let i = 0; i < REQUESTS_A_FILE + 1; i++) await requestCorrection(env, { kind: 'video', subject: 'v1', userId: `x${i}`, want: 'show' }, NOW);
		assert.equal(count('blur_requests'), REQUESTS_A_FILE);
		assert.deepEqual(await report('real'), { result: 'stored', blurred: true });
	});
	it('reports blur so many videos a day; the next ones go to the top of the list', async () => {
		const { env, db, report, read } = await withVideo({ of: REV, veil, result: 'women', blurred });
		await requestCorrection(env, { kind: 'picture', subject: PICTURE, userId: OWNER, want: 'show' }, NOW - DAY);
		const insert = db.db.prepare("INSERT INTO blur_cases (id, kind, subject, source, of_rev, veiled_at, created_at, updated_at) VALUES (?, 'video', ?, '0', 'x', ?, 1, 1)");
		for (let i = 0; i < BLURS_A_DAY; i++) insert.run(`c${i}`, `other${i}`, NOW - 5);
		assert.deepEqual(await report('a'), { result: 'stored', blurred: false });
		assert.equal(blurPlay(await read()).play, 'blurred');
		const { items } = await listCorrections(env, 'open');
		assert.deepEqual(items.map((i) => [i.kind, i.first]), [['video', true], ['picture', false]]);
		assert.deepEqual(await report('b', NOW + DAY), { result: 'stored', blurred: true }, 'and the next day it is blurred again');
	});
	it('nobody of the channel decides, nor who uploaded it; only the owner counts as owner', async () => {
		const { env, db, decide } = await withVideo(undefined, { uploadedBy: 'usr_helper' });
		await env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'usr_boss', members: [{ userId: 'usr_editor', role: 'editor' }] }));
		const video = JSON.parse(env.videos.store.get('v1'));
		await env.videos.put('v1', JSON.stringify({ ...video, channelId: 'ch1' }));
		const id = await caseFor(env, 'video', 'v1');
		for (const who of ['usr_boss', 'usr_editor', 'usr_helper', OWNER]) await assert.rejects(decide(id, 'keep', NOW, who), refused('own'), who);
		await requestCorrection(env, { kind: 'video', subject: 'v1', userId: 'usr_boss', want: 'blur' }, NOW);
		await requestCorrection(env, { kind: 'video', subject: 'v1', userId: 'usr_editor', want: 'blur' }, NOW).catch(refused('nothing_to_correct'));
		assert.equal((db.db.prepare("SELECT owner FROM blur_requests WHERE user_id = 'usr_boss'").get() as { owner: number }).owner, 1);
	});
	it('a deleted video, and one under a takedown, are not touched, also by what was decided before', async () => {
		for (const mark of [{ isDeleted: true }, { csamTakedown: { jobId: 'j' } }]) {
			const { env, one, read, decide } = await withVideo({ of: REV, veil, result: 'women', blurred });
			const id = await caseFor(env, 'video', 'v1');
			during(env.videos, async () => { throw new Error('away'); });
			assert.equal((await decide(id, 'show')).applied, 'due');
			await env.videos.put('v1', JSON.stringify({ ...(await read()), ...mark }));
			await finishCorrections(env, NOW + 10 * 60_000);
			assert.deepEqual([(await read()).womenBlur.result, one().apply], ['women', 'due']);
			await assert.rejects(decide(id, 'keep'), refused('not_found'));
		}
	});
	it('a new file put on while a decision is carried out is left alone', async () => {
		const { env, decide, one, read } = await withVideo({ of: REV, veil, result: 'women', blurred });
		const id = await caseFor(env, 'video', 'v1');
		const put = env.videos.put.bind(env.videos);
		during(env.videos, async () => put('v1', JSON.stringify({ ...(await read()), womenBlur: { of: 'bbbbbbbb22222222' } })));
		await decide(id, 'show');
		assert.deepEqual((await read()).womenBlur, { of: 'bbbbbbbb22222222' });
		assert.equal(one().apply, 'moot');
	});
	it('an older decision that lands late does not replace a newer one, also before the newer one has ended', async () => {
		const { env, one, decide, read } = await withVideo({ of: REV, veil, result: 'women', blurred });
		const id = await caseFor(env, 'video', 'v1');
		let seen = '';
		during(env.videos, async () => {
			await decide(id, 'blur', NOW, 'mod2');
			// Another worker takes over after the claim ran out, writes, and is still not done when the first one goes on
			const { batch } = env.SEARCH_DB;
			env.SEARCH_DB.batch = async () => { throw new Error('not ended yet'); };
			await finishCorrections(env, NOW + 10 * 60_000).catch(() => undefined);
			env.SEARCH_DB.batch = batch;
			seen = blurPlay(await read()).play;
		});
		await decide(id, 'show');
		assert.equal(seen, 'veil');
		assert.equal(blurPlay(await read()).play, 'veil');
		await finishCorrections(env, NOW + 60 * 60_000);
		assert.deepEqual([one().apply, blurPlay(await read()).play], ['done', 'veil']);
	});
	it('a Studio edit is other content: what was decided about the one before does not count', async () => {
		const { env, decide, read, report, one } = await withVideo({ of: REV, veil, result: 'women', blurred });
		await report('a');
		await decide(one().id, 'show');
		await env.videos.put('v1', JSON.stringify({ ...(await read()), studioMedia: { active: 'edit1' }, womenBlur: { of: REV, veil, result: 'women', blurred } }));
		assert.deepEqual(await report('a'), { result: 'stored', blurred: true });
		assert.deepEqual([one().source, one().decisions], ['0:edit1', 0]);
	});
	describe("a check's answer", () => {
		const NEXT = 'bbbbbbbb22222222';
		const encoded = async (s: Awaited<ReturnType<typeof withVideo>>) => s.env.videos.put('v1', JSON.stringify({ ...(await s.read()), r2: { status: 'ready', rev: NEXT, access: 'priv' } }));
		const check = (s: Awaited<ReturnType<typeof withVideo>>, result: 'women' | 'none', of = NEXT) => saveVideoCheck(s.env, 'v1', { of, result, veil, ...(result === 'women' ? { blurred } : {}) } as never, NOW);
		it('is written as it is where nobody asked, and only for an encode the video has', async () => {
			const s = await withVideo();
			assert.equal(await check(s, 'women'), 'other');
			await encoded(s);
			assert.equal(await check(s, 'women'), 'written');
			assert.deepEqual((await s.read()).womenBlur, { of: NEXT, veil, blurred, result: 'women' });
			assert.equal(s.count('blur_cases'), 0);
			await s.env.videos.put('v1', JSON.stringify({ ...(await s.read()), isDeleted: true }));
			assert.equal(await check(s, 'none'), 'held');
		});
		it('never replaces what a person decided about the same content', async () => {
			for (const [decision, answer, plays] of [['show', 'women', 'clear'], ['blur', 'none', 'veil'], ['keep', 'none', 'veil']] as const) {
				const s = await withVideo({ of: REV, veil, result: 'women', blurred });
				await s.decide(await caseFor(s.env, 'video', 'v1'), decision);
				await encoded(s);
				await check(s, answer);
				assert.equal(blurPlay(await s.read()).play, plays, decision);
				await check(s, answer);
				assert.equal(blurPlay(await s.read()).play, plays, `${decision}, checked again`);
			}
		});
		it('does not unblur what a report blurred; `keep` then goes back to this answer', async () => {
			const s = await withVideo({ of: REV, veil, result: 'women', blurred });
			await s.report('a');
			await encoded(s);
			await check(s, 'none');
			assert.equal(blurPlay(await s.read()).play, 'veil');
			assert.deepEqual([s.one().veiled, s.one().status, s.one().of_rev], [1, 'open', NEXT]);
			await s.decide(s.one().id, 'keep');
			assert.equal(blurPlay(await s.read()).play, 'clear');
		});
		it('a decision while it is being written wins', async () => {
			const s = await withVideo({ of: REV, veil, result: 'women', blurred });
			const id = await caseFor(s.env, 'video', 'v1');
			during(s.env.videos, () => s.decide(id, 'blur'));
			await check(s, 'none', REV);
			assert.equal(blurPlay(await s.read()).play, 'veil');
		});
		it('about the encode before does not replace the one about this encode', async () => {
			const s = await withVideo({ of: REV, veil });
			await s.env.videos.put('v1', JSON.stringify({ ...(await s.read()), r2: { status: 'ready', rev: NEXT, access: 'priv', previous: { rev: REV } } }));
			assert.equal(await check(s, 'women', REV), 'written', 'until there is one');
			assert.equal(await check(s, 'none'), 'written');
			assert.equal(await check(s, 'women', REV), 'other');
			assert.deepEqual((await s.read()).womenBlur, { of: NEXT, veil, result: 'none' });
		});
		it('since the only decision is what its undo goes back to', async () => {
			for (const [later, plays] of [['women', 'blurred'], ['none', 'clear']] as const) {
				const s = await withVideo({ of: REV, veil, blurred, result: later === 'women' ? 'none' : 'women' });
				const id = await caseFor(s.env, 'video', 'v1');
				await s.decide(id, 'keep');
				await check(s, later, REV);
				await undoDecision(s.env, { id, actorId: 'mod', version: s.one().version }, NOW + 1);
				assert.equal(blurPlay(await s.read()).play, plays);
			}
			// The undo of a second decision goes back to the first one, and after a report to the blurred video
			const second = await withVideo({ of: REV, veil, blurred, result: 'women' });
			const id = await caseFor(second.env, 'video', 'v1');
			await second.decide(id, 'blur');
			await second.decide(id, 'show');
			await check(second, 'none', REV);
			await undoDecision(second.env, { id, actorId: 'mod', version: second.one().version }, NOW + 1);
			assert.equal(blurPlay(await second.read()).play, 'veil');
			const reported = await withVideo({ of: REV, veil, blurred, result: 'women' });
			await reported.report('a');
			await reported.decide(reported.one().id, 'show');
			await check(reported, 'none', REV);
			await undoDecision(reported.env, { id: reported.one().id, actorId: 'mod', version: reported.one().version }, NOW + 1);
			assert.equal(blurPlay(await reported.read()).play, 'veil');
		});
		it('of other content starts again', async () => {
			const s = await withVideo({ of: REV, veil, result: 'women', blurred });
			await s.decide(await caseFor(s.env, 'video', 'v1'), 'show');
			await s.env.videos.put('v1', JSON.stringify({ ...(await s.read()), studioMedia: { active: 'edit1' } }));
			await encoded(s);
			await check(s, 'women');
			assert.equal(blurPlay(await s.read()).play, 'blurred');
		});
	});
	it('a new encode that came without all this can be reported and blurred again while nobody has decided', async () => {
		const { env, video, report, read } = await withVideo({ of: REV, veil, result: 'women', blurred });
		await report('a');
		await env.videos.put('v1', JSON.stringify({ ...video, r2: { ...video.r2, rev: 'bbbbbbbb22222222' }, womenBlur: { of: 'bbbbbbbb22222222', veil, result: 'none' } }));
		assert.deepEqual(await report('b'), { result: 'stored', blurred: true });
		assert.equal(blurPlay(await read()).play, 'veil');
	});
	it('the undo after the only one who reported it was erased leaves the blurred video in the list', async () => {
		const { env, db, report, decide, one } = await withVideo({ of: REV, veil, result: 'women', blurred });
		await report('a');
		const { version } = await decide(one().id, 'show');
		await eraseCorrectionsOf(db as never, 'a');
		await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW);
		assert.deepEqual((await listCorrections(env, 'open')).items.map((i) => i.blurredUntilDecided), [true]);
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
		const { env, ask, one, decide, count } = await setup();
		await ask();
		await decide(one().id, 'show');
		await erasePicture(env, PICTURE);
		assert.deepEqual(['picture_blur', 'blur_cases', 'blur_requests', 'blur_case_log'].map(count), [0, 0, 0, 0]);
		assert.equal(env.MEDIA.store.size + env.MEDIA_PRIVATE.store.size, 0);
	});
	it('an account: its requests go, its decisions stay without its name', async () => {
		const { env, db, ask, one, decide, count } = await setup();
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
	it('a request of an erased account stays in an open case as one of nobody, and the video blurred', async () => {
		const { env, db } = await setup();
		const video = videoFixture({ id: 'v1', userId: OWNER, uploadStatus: 'ready', isPublic: true, r2: { status: 'ready', rev: REV, access: 'priv' }, womenBlur: { of: REV, veil: { rev: 'eeeeeeee11111111', access: 'priv' }, result: 'none' } });
		await env.videos.put('v1', JSON.stringify(video));
		for (const userId of ['usr_x']) await requestCorrection(env, { kind: 'video', subject: 'v1', userId, want: 'blur' }, NOW);
		await eraseCorrectionsOf(db as never, 'usr_x');
		const [item] = (await listCorrections(env, 'open')).items;
		assert.deepEqual([item!.blur, item!.blurredUntilDecided], [1, true]);
		assert.equal(JSON.stringify(db.db.prepare('SELECT * FROM blur_requests').all()).includes('usr_x'), false);
	});
	it('both ways an account is erased take its requests and the cases of its videos, and its copy of its data has the requests', async () => {
		for (const run of [false, true]) {
			const { env: some, db, count } = await setup();
			const buckets = Object.fromEntries(['profiles', 'channel_sections', 'channel_tabs', 'watch_history', 'community_posts', 'playlists', 'upload-defaults', 'reports', 'subtitles'].map((name) => [name, new MemoryBucket()]));
			const env = { ...some, ...buckets, queue: new MemoryQueue() };
			await env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', userId: 'usr_x', channelId: '', womenBlur: { of: REV, result: 'none' } } as never)));
			await caseFor(env, 'video', 'v1', NOW);
			db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES ('/other.jpg', 'none', 'public', 'bbbbbbbb11111111', 'jpg', 1, 1)").run();
			await requestCorrection(env, { kind: 'picture', subject: '/other.jpg', userId: 'usr_x', want: 'blur' }, NOW);
			assert.deepEqual((await collectUserData(env, 'usr_x', new OperationBudget(200))).blurRequests.map((r) => r.subject), ['/other.jpg']);
			for (const kind of ['channel', 'video', 'profile'] as const) await runOwnershipPass(env, kind, { maxPages: 10 });
			if (run) assert.equal((await eraseRunUserData(env, 'usr_x', new OperationBudget(900))).complete, true);
			else {
				let token: string | undefined;
				let complete = false;
				for (let i = 0; i < 40 && !complete; i++) ({ complete, resumeToken: token } = await eraseUserData(env, 'usr_x', new OperationBudget(200), {}, { resumeToken: token, pageSize: 2 }));
				assert.ok(complete);
			}
			assert.equal(env.videos.store.has('v1'), false);
			assert.equal(count('blur_cases'), 1, 'the case of the other picture');
			assert.equal(JSON.stringify(db.db.prepare('SELECT * FROM blur_requests').all()).includes('usr_x'), false);
		}
	});
});

describe('the internal routes', () => {
	const post = (body: object) => ({ method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
	it('list, look and decide; a look is written down, and nobody is told who asked', async () => {
		const { env, ask, one, row } = await setup();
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
		const { env, db } = await setup('none');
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
		const { env, takedown, ask, one } = await setup();
		await ask();
		const id = one().id;
		takedown('user', OWNER);
		assert.deepEqual((await listCorrections(env, 'open')).items, []);
		await assert.rejects(readCorrection(env, id), refused('not_found'));
		await assert.rejects(recordLook(env, id, 'mod'), refused('not_found'));
		await assert.rejects(decideCorrection(env, { id, actorId: 'mod', decision: 'show', version: one().version }, NOW), refused('not_found'));
		await assert.rejects(ask('usr_other'), refused('not_found'));
	});
});

/** Name the media buckets and delete something */
const MAY_DELETE_MEDIA = [
	'endpoints/captions/captionDrafts.ts',
	'endpoints/studio/brandKit.ts',
	'lib/audio-tracks/service.ts',
	'lib/captions/jobs.ts',
	'lib/csam/contain.ts',
	'lib/csam/evidence.ts',
	'lib/live/edge.ts',
	'lib/live/finalize.ts',
	'lib/live/thumbnail.ts',
	'lib/media/backfill/removal.ts',
	'lib/media/blur-guard.ts',
	'lib/media/picture-blur.ts',
	'lib/media/picture-files.ts',
	'lib/media/prebuilt.ts',
	'lib/media/prebuiltUploads.ts',
	'lib/media/r2-delivery.ts',
	'lib/model/view.ts',
	'lib/privacy/erase-media.ts',
	'lib/privacy/user-data.ts',
	'lib/review/recheck.ts',
	'lib/search/sync.ts',
	'lib/studio/shorts.ts',
	'routers/admin.router.ts',
];
const NAME_THE_ANSWER = [
	'endpoints/playlist/playlistFetch.ts',
	// Only whether there is one
	'lib/audio-tracks/service.ts',
	'lib/media/blur-corrections.ts',
	'lib/media/blur-guard.ts',
	// Only the fully blurred version, never the answer
	'lib/media/blur-veil.ts',
	'lib/media/providers/types.ts',
	'lib/media/r2-delivery.ts',
	'lib/media/video-blur-answer.ts',
	'lib/search/query.ts',
	'lib/transformations.ts',
];
/**
 * These read the source for a word, not for a way of writing. A file that is not in the list may be fine: look whether it
 * deletes a file of an uploaded picture, or writes what the check found in a video. If it does neither, add it.
 */
describe('one place for each', () => {
	const files = (readdirSync('src', { recursive: true }) as string[]).filter((name) => name.endsWith('.ts')).map((name) => ({ name, text: readFileSync(`src/${name}`, 'utf8') }));
	const withAll = (...words: RegExp[]) => files.filter(({ text }) => words.every((word) => word.test(text))).map(({ name }) => name).sort();
	it("only picture-files.ts deletes a picture's file", () => {
		assert.deepEqual(withAll(/\bMEDIA(_PRIVATE)?\b/, /\bdelete\b/), MAY_DELETE_MEDIA);
		assert.deepEqual(withAll(/\bdeleteStoredFile\b/), ['lib/media/imageFiles.ts', 'lib/media/picture-files.ts', 'lib/privacy/erase-media.ts'], 'the others delete the picture itself, with its row');
		assert.deepEqual(withAll(/\berasing\b/, /\bdeletePictureFile\b/), ['lib/media/picture-blur.ts', 'lib/media/picture-files.ts'], 'nobody else passes the look for an original');
	});
	it("only video-blur-answer.ts writes a video's answer", () => {
		assert.deepEqual(withAll(/\bwomenBlur\b/), NAME_THE_ANSWER);
	});
});
