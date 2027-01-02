/**
 * Corrections of the check for women (docs/features/blur-women.md §Corrections): who may ask and how often, who decides,
 * that the file becomes what was decided and a clear copy that has to go is gone, and that nothing stays of an erased one.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { blurPlay, clearPictureKey, forgetFeatureSwitches, shownPictureKey, writeFeatureSwitch } from '@al-ummah/shared-types';
import { blurWomenOn, forgetBlurWomen } from '../src/lib/blur-women';
import { createBlurCorrectionsInternalRouter } from '../src/endpoints/media/blurCorrectionsInternal';
import {
	caseFor, correctionsAskedBy, decideCorrection, eraseCorrectionsOf, finishCorrections, finishGreyPictures, CORRECTED_SHOWN_MS, listCorrections, ownerState, readCorrection, recordLook, REQUESTS_A_DAY, REQUESTS_A_FILE, requestCorrection, retryNotice, saveVideoCheck, TELL_MS, TELL_TRIES, tellOwners, UNDO_MS, undoDecision,
	type Decision,
} from '../src/lib/media/blur-corrections';
import { erasePicture, storedUrls } from '../src/lib/media/picture-blur';
import { finishCopies } from '../src/lib/media/picture-state';
import { GREY_TRIES, recheckFailed, reportPictureTrouble, savePictureResult } from '../src/lib/media/picture-check';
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
/** What came to the Errors page, in order: a key, or 'gone' and a key */
let errors: any[];
let cloudflare = 200;
beforeEach(() => {
	stored = new Map();
	purged = [];
	errors = [];
	cloudflare = 200;
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const { pathname, hostname } = new URL(input);
		if (hostname === 'api.bunny.net') return new Response(null);
		if (hostname === 'errors.test') {
			const batch = JSON.parse(init!.body as string);
			errors.push(...(batch.events ?? []).map((e: any) => e.action), ...(batch.resolved ?? []).map((r: any) => `gone ${r.key}`));
			return new Response(null);
		}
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
		image_storage_key: 'key', ZONE: 'zone', BUNNY_API_KEY: 'key', MEDIA_CDN_API_TOKEN: 'token', ENVIRONMENT: 'production', queue: new MemoryQueue(),
	} as any;
	const private_ = state === 'women';
	db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, shown_rev, shown_ext, created_at, updated_at) VALUES (?, ?, ?, ?, 'jpg', ?, ?, 1, 1)").run(PICTURE, state, private_ ? 'private' : 'public', REV, private_ ? COPY : null, private_ ? 'jpg' : null);
	db.db.prepare('INSERT INTO image_owners (path, kind, owner_id, channel_id, created_at) VALUES (?, \'post_image\', ?, NULL, ?)').run(PICTURE, OWNER, '2026-12-01T00:00:00.000+00:00');
	if (private_) {
		env.MEDIA_PRIVATE.store.set(clearPictureKey({ clearRev: REV, ext: 'jpg' }), 'clear');
		env.MEDIA.store.set(shownPictureKey(COPY, 'jpg'), 'blurred');
		db.db.prepare("INSERT INTO picture_copies (rev, clear_rev, ext, kind, state, created_at) VALUES (?, ?, 'jpg', 'blurred', 'used', 1)").run(COPY, REV);
	} else stored.set(`/zone${PICTURE}`, 'clear');
	forgetFeatureSwitches();
	forgetBlurWomen();
	await setSwitch(env, true);
	const row = () => ({ ...(db.db.prepare('SELECT state, clear, shown_rev AS shown FROM picture_blur').get() as object) }) as { state: string; clear: string; shown: string | null };
	const one = () => ({ ...(db.db.prepare('SELECT * FROM blur_cases').get() as object) }) as Record<string, any>;
	/** The public copies by what they are, with their state */
	const copies = () => Object.fromEntries((db.db.prepare('SELECT rev, kind, state FROM picture_copies ORDER BY kind').all() as { rev: string; kind: string; state: string }[]).map((c) => [`${c.kind} ${c.state}`, c.rev]));
	const count = (table: string) => (db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
	const ask = (userId = OWNER, want: 'show' | 'blur' = 'show', now = NOW, subject = PICTURE) => requestCorrection(env, { kind: 'picture', subject, userId, want }, now);
	const decide = (id: string, decision: Decision, now = NOW, actorId = 'mod') => decideCorrection(env, { id, actorId, decision, version: one().version }, now);
	const takedown = (kind: string, id: string) => db.db.prepare("INSERT INTO admin_jobs (id, kind, target_kind, target_id, status, actor_id, created_at, updated_at) VALUES ('j1', 'csam.contain', ?, ?, 'running', 'admin', 'x', 'x')").run(kind, id);
	/** Every notice since the last look, once the time for an undo is over */
	const told = async (now = NOW) => {
		await tellOwners(env, now + TELL_MS);
		return env.queue.messages.splice(0).map(({ payload: p }: any) => ({ to: p.recipientUserId, what: p.notificationKey, url: p.actionUrl }));
	};
	return { env, db, row, one, copies, count, ask, decide, takedown, told };
}
const refused = (code: string) => (error: { code?: string }) => error.code === code;

describe('who may ask, and how often', () => {
	it("only the owner says that there is no woman in a picture; anybody says that one is not blurred", async () => {
		const { ask } = await setup();
		await assert.rejects(ask('usr_other'), refused('not_owner'));
		assert.deepEqual(await ask(), { result: 'stored' });
		assert.deepEqual(await ask(), { result: 'joined' });
		await assert.rejects(ask(OWNER, 'blur'), refused('nothing_to_correct'));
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
		const { ask, one, decide, told } = await setup('none');
		await ask('usr_x', 'blur');
		await decide(one().id, 'blur');
		assert.equal((await ask()).result, 'stored');
		await decide(one().id, 'blur');
		await told();
		await assert.rejects(ask(), refused('already_decided'), 'once');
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
		assert.deepEqual(await ask('usr_more', 'blur'), { result: 'joined' });
		await decide(one().id, 'keep');
		assert.deepEqual(await ask('usr_0', 'blur', NOW + 1), { result: 'joined' });
		assert.equal(one().status, 'decided');
		assert.deepEqual(await ask('usr_more', 'blur', NOW + 1), { result: 'stored' });
		assert.equal(count('blur_requests WHERE round >= 0'), REQUESTS_A_FILE + 1);
		assert.equal(one().status, 'open');
	});
	it('one that a full file does not keep still counts against the day, and is told to nobody on the team', async () => {
		const { env, db, ask, one, count } = await setup('none');
		for (let i = 0; i < REQUESTS_A_FILE; i++) await ask(`usr_${i}`, 'blur');
		await ask('usr_x', 'blur');
		await ask('usr_x', 'blur');
		const others = Array.from({ length: REQUESTS_A_DAY }, (_, i) => `/p${i}.jpg`);
		others.forEach((path, i) => db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'none', 'public', ?, 'jpg', 1, 1)").run(path, `bbbbbbbb0000000${i}`));
		for (const path of others.slice(1)) await ask('usr_x', 'blur', NOW, path);
		await assert.rejects(ask('usr_x', 'blur', NOW, others[0]), refused('too_many'));
		assert.equal(count("blur_requests WHERE user_id = 'usr_x'"), REQUESTS_A_DAY, 'the same one twice counts once');
		const first = (await listCorrections(env, 'open')).items.find((i) => i.subject === PICTURE);
		assert.deepEqual([first!.blur, (await readCorrection(env, one().id, NOW)).requests.length], [REQUESTS_A_FILE, REQUESTS_A_FILE]);
	});
	it('a full file does not take one who has used up the day, and what was only counted takes no place of a report', async () => {
		const { db, ask, count } = await setup('none');
		for (let i = 0; i < REQUESTS_A_FILE; i++) await ask(`usr_${i}`, 'blur');
		for (let i = 0; i < REQUESTS_A_DAY; i++) {
			db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'none', 'public', ?, 'jpg', 1, 1)").run(`/p${i}.jpg`, `bbbbbbbb0000000${i}`);
			await ask('usr_x', 'blur', NOW, `/p${i}.jpg`);
		}
		await assert.rejects(ask('usr_x', 'blur'), refused('too_many'));
		assert.equal(count("blur_requests WHERE user_id = 'usr_x'"), REQUESTS_A_DAY);

		const blurred = await setup();
		for (let i = 0; i < REQUESTS_A_FILE; i++) await blurred.ask(`usr_${i}`, 'blur');
		blurred.db.db.exec("UPDATE picture_blur SET state = 'none'");
		assert.deepEqual(await blurred.ask('usr_real', 'blur'), { result: 'stored' });
		assert.equal((await listCorrections(blurred.env, 'open')).items[0]!.blur, 1);
		await blurred.ask(OWNER, 'blur');
		assert.equal((await listCorrections(blurred.env, 'open')).items[0]!.byOwner, false, 'the owner does not say that it is a mistake');
	});
	it('a report that is only counted lives as long as one that the team has: no repeat costs a place, and the copy of the data has both alike', async () => {
		const seen = [];
		for (const state of ['women', 'none'] as const) {
			const { env, db, ask, count } = await setup(state);
			await ask('usr_x', 'blur');
			for (const days of [1, 2, 40]) {
				await finishCorrections(env, Math.ceil(NOW / 3_600_000) * 3_600_000 + days * DAY);
				assert.deepEqual(await ask('usr_x', 'blur', NOW + days * DAY + 1), { result: 'joined' });
			}
			const before = await correctionsAskedBy(db as never, 'usr_x');
			assert.equal(count(`blur_requests WHERE round = ${state === 'women' ? -1 : 0}`), 1);
			// The case waits in the one and not in the other: the account's part of it goes all the same
			await eraseCorrectionsOf(db as never, 'usr_x');
			seen.push([before, await correctionsAskedBy(db as never, 'usr_x'), count("blur_requests WHERE user_id = 'usr_x'")]);
			assert.equal(count('blur_requests'), state === 'women' ? 0 : 1);
		}
		assert.equal((seen[0]![0] as unknown[]).length, 1);
		assert.deepEqual(seen[0], seen[1]);
	});
	it('what was only counted becomes no request of nobody when its account is erased, also in a case that waits', async () => {
		const { env, db, ask, one } = await setup('none');
		for (let i = 0; i < REQUESTS_A_FILE; i++) await ask(`usr_${i}`, 'blur');
		await ask('usr_x', 'blur');
		assert.equal(await eraseCorrectionsOf(db as never, 'usr_x'), 1);
		assert.equal((db.db.prepare('SELECT COUNT(*) AS n FROM blur_requests').get() as { n: number }).n, REQUESTS_A_FILE);
		assert.equal((await readCorrection(env, one().id, NOW)).requests.length, REQUESTS_A_FILE);
	});
	it('one that was only counted and is said again reaches the team when it can, and still counts once', async () => {
		const { env, db, ask, one, count } = await setup();
		await ask('usr_x', 'blur');
		assert.equal(one().status, 'idle');
		db.db.exec("UPDATE picture_blur SET state = 'none'");
		assert.deepEqual(await ask('usr_x', 'blur', NOW + 1), { result: 'stored' });
		assert.deepEqual([one().status, count('blur_requests'), (await listCorrections(env, 'open')).items[0]!.blur], ['open', 1, 1]);
		assert.deepEqual(await ask('usr_x', 'blur', NOW + 2), { result: 'joined' });
		assert.equal((await correctionsAskedBy(db as never, 'usr_x'))[0]!.createdAt, new Date(NOW).toISOString());
	});
	it('those that were only counted and are said again fill a file like others, also after a decision', async () => {
		const { env, ask, one, decide } = await setup('none');
		const all = Array.from({ length: 4 * REQUESTS_A_FILE }, (_, i) => `usr_${i}`);
		for (const who of all) await ask(who, 'blur');
		await decide(one().id, 'keep', NOW + 1);
		for (const who of all) await ask(who, 'blur', NOW + 2);
		const heard = async () => (await readCorrection(env, one().id, NOW)).requests.length;
		assert.equal(await heard(), 2 * REQUESTS_A_FILE);
		await decide(one().id, 'keep', NOW + 3);
		for (const who of all) await ask(who, 'blur', NOW + 4);
		assert.equal(await heard(), 3 * REQUESTS_A_FILE);
	});
	it('a report that is only counted takes the same work as one that the team sees', async () => {
		const work = [];
		for (const state of ['women', 'none'] as const) {
			const { env, ask } = await setup(state);
			await blurWomenOn(env);
			const asked: string[] = [];
			const { prepare } = env.SEARCH_DB;
			env.SEARCH_DB.prepare = function (sql: string) { asked.push(sql); return prepare.call(this, sql); };
			await ask('usr_x', 'blur');
			work.push(asked);
		}
		assert.ok(work[0]!.length > 5);
		assert.deepEqual(work[0], work[1]);
	});
	it("a stranger can't tell a picture that is blurred from one that is not: the same answers, the same limit, and nothing for the team", async () => {
		const seen = [];
		for (const state of ['women', 'none'] as const) {
			const { env, db, ask, one, decide, count } = await setup(state);
			for (let i = 1; i < REQUESTS_A_DAY; i++) {
				db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'none', 'public', ?, 'jpg', 1, 1)").run(`/p${i}.jpg`, `bbbbbbbb0000000${i}`);
				await ask('usr_x', 'blur', NOW, `/p${i}.jpg`);
			}
			await ask('usr_x', 'blur');
			await ask('usr_x', 'blur');
			db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES ('/q.jpg', 'none', 'public', 'bbbbbbbb99999999', 'jpg', 1, 1)").run();
			seen.push(await ask('usr_x', 'blur', NOW, '/q.jpg').catch((e) => e.code));
			const id = (db.db.prepare('SELECT id FROM blur_cases WHERE subject = ?').get(PICTURE) as { id: string }).id;
			assert.equal((await listCorrections(env, 'open')).items.some((i) => i.id === id), state === 'none');
			if (state !== 'women') continue;
			// Its decision and the undo leave it out of the list as well, and the owner is not taken for somebody else's report
			const { version } = await decideCorrection(env, { id, actorId: 'mod', decision: 'keep', version: 1 }, NOW);
			await undoDecision(env, { id, actorId: 'mod', version }, NOW);
			assert.equal((db.db.prepare('SELECT status FROM blur_cases WHERE id = ?').get(id) as { status: string }).status, 'idle');
			assert.equal(count("blur_requests WHERE round = -1"), 1);
		}
		assert.deepEqual(seen, ['too_many', 'too_many']);
	});
	it('an owner who had not asked when somebody decided may ask, whatever that was about', async () => {
		const women = { result: 'women' as const, bytes: new TextEncoder().encode('blurred').buffer as ArrayBuffer, ext: 'jpg' };
		const checkedLater = async (s: Awaited<ReturnType<typeof setup>>) => {
			s.db.db.exec("UPDATE picture_blur SET state = 'waiting'");
			assert.equal(await savePictureResult(s.env, REV, women, NOW), true);
			assert.equal(s.row().state, 'women');
		};
		for (const [state, checked, reported] of [['none', 'before', true], ['failed', 'before', true], ['failed', 'after', true], ['failed', 'after', false], ['none', 'after', false], ['none', 'after', true], ['women', 'never', false], ['women', 'never', true]] as const) {
			const s = await setup(state);
			const what = `${state}, checked ${checked} the decision, reported: ${reported}`;
			if (reported) await s.ask('usr_x', 'blur');
			else await caseFor(s.env, 'picture', PICTURE);
			if (checked === 'before') await checkedLater(s);
			await s.decide(s.one().id, 'keep');
			if (checked === 'after') await checkedLater(s);
			assert.equal(await ownerState(s.env, PICTURE, OWNER, NOW + 1), 'blurred', what);
			assert.deepEqual(await s.ask(OWNER, 'show', NOW + 1), { result: 'stored' }, what);
			assert.equal(await ownerState(s.env, PICTURE, OWNER, NOW + 1), 'asked', what);
			assert.deepEqual(await s.ask(OWNER, 'show', NOW + 1), { result: 'joined' }, what);
			await s.decide(s.one().id, 'keep', NOW + 2);
			await s.told(NOW + 2);
			assert.equal(await ownerState(s.env, PICTURE, OWNER, NOW + 3), 'kept', what);
			await assert.rejects(s.ask(OWNER, 'show', NOW + 3), refused('already_decided'), what);
		}
	});
	it('one that is blurred already and blurred again by somebody gives the owner no second time, and neither does a report that was only counted', async () => {
		for (const decision of ['keep', 'blur'] as const) {
			const s = await setup('none');
			await s.ask('usr_x', 'blur');
			s.db.db.exec("UPDATE picture_blur SET state = 'waiting'");
			await savePictureResult(s.env, REV, { result: 'women', bytes: new TextEncoder().encode('blurred').buffer as ArrayBuffer, ext: 'jpg' }, NOW);
			await s.ask();
			await s.decide(s.one().id, decision, NOW + 1);
			await s.told(NOW + 1);
			assert.equal(await ownerState(s.env, PICTURE, OWNER, NOW + 2), 'kept', decision);
			await assert.rejects(s.ask(OWNER, 'show', NOW + 2), refused('already_decided'), decision);
		}
		// Shown, and blurred again without a report that the team knows of
		const s = await setup();
		await s.ask('usr_x', 'blur');
		await s.ask();
		await s.decide(s.one().id, 'show', NOW + 1);
		s.env.IMAGES = undefined;
		await s.decide(s.one().id, 'blur', NOW + 2, 'mod2');
		await s.told(NOW + 2);
		assert.equal(await ownerState(s.env, PICTURE, OWNER, NOW + 3), 'kept');
		// Nor is their own report one of somebody else
		await s.decide(s.one().id, 'show', NOW + 4);
		await s.ask(OWNER, 'blur', NOW + 5);
		await s.decide(s.one().id, 'blur', NOW + 6);
		await s.told(NOW + 6);
		assert.equal(await ownerState(s.env, PICTURE, OWNER, NOW + 7), 'kept');
	});
	it('what an owner asked about the picture before, or another owner asked, is not taken for theirs', async () => {
		const s = await setup();
		await s.ask();
		await s.decide(s.one().id, 'keep', NOW + 1);
		s.db.db.exec("UPDATE picture_blur SET clear_rev = 'eeeeeeee22222222'");
		const id = await caseFor(s.env, 'picture', PICTURE, NOW + 2);
		await s.decide(id, 'keep', NOW + 2);
		assert.equal(await ownerState(s.env, PICTURE, OWNER, NOW + 3), 'blurred');
		assert.deepEqual(await s.ask(OWNER, 'show', NOW + 3), { result: 'stored' });

		const two = await setup();
		two.db.db.exec("UPDATE image_owners SET channel_id = 'ch1'");
		await two.env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'usr_channel' }));
		await two.ask();
		await two.decide(two.one().id, 'keep', NOW + 1);
		await two.told(NOW + 1);
		assert.deepEqual([await ownerState(two.env, PICTURE, OWNER, NOW + 2), await ownerState(two.env, PICTURE, 'usr_channel', NOW + 2)], ['kept', 'blurred']);
		assert.deepEqual(await two.ask('usr_channel', 'show', NOW + 2), { result: 'stored' });
	});
	it("after a decision the owner can't ask for the same picture again", async () => {
		const { ask, one, decide, told } = await setup();
		await ask();
		await decide(one().id, 'keep');
		await told();
		await assert.rejects(ask(), refused('already_decided'));
	});
});

describe('a decision about a picture', () => {
	it('no woman: everyone gets the picture, and the undo takes its clear copy away again', async () => {
		const { env, ask, one, row, copies, decide } = await setup();
		await ask();
		const { applied, version } = await decide(one().id, 'show');
		assert.equal(applied, 'done');
		const shown = row();
		assert.deepEqual([shown.state, shown.clear], ['none', 'private']);
		assert.ok(shown.shown && shown.shown !== COPY);
		assert.equal(new TextDecoder().decode(env.MEDIA.store.get(shownPictureKey(shown.shown!, 'jpg'))), 'clear');
		assert.deepEqual(copies(), { 'blurred used': COPY, 'clear used': shown.shown });

		assert.equal((await undoDecision(env, { id: one().id, actorId: 'mod2', version }, NOW + UNDO_MS)).applied, 'done');
		assert.deepEqual(row(), { state: 'women', clear: 'private', shown: COPY });
		assert.deepEqual([...env.MEDIA.store.keys()], [shownPictureKey(COPY, 'jpg')]);
		assert.ok(purged.some((body) => body.includes(shown.shown!)), 'its address is emptied from the cache');
		assert.deepEqual([one().status, one().decisions, copies()], ['open', 0, { 'blurred used': COPY }]);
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
		assert.deepEqual([one().status, one().apply, one().claim], ['open', 'done', null]);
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
			assert.deepEqual([one().apply, one().claim], ['done', null]);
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
		const { env, ask, one, row, copies, decide } = await setup();
		await ask();
		await decide(one().id, 'show');
		const clear = row().shown!;
		env.MEDIA_PRIVATE.store.clear();
		assert.equal((await decide(one().id, 'blur')).applied, 'done');
		assert.deepEqual([row().shown, copies()], [COPY, { 'blurred used': COPY, 'clear going': clear }]);
		assert.equal((await reportPictureTrouble(env, undefined)).stuck, 0);
		for (let i = 1; i < 6; i++) await finishCopies(env, NOW + i * 2 * 60 * 60_000);
		assert.ok(env.MEDIA.store.has(shownPictureKey(clear, 'jpg')));
		assert.equal((await reportPictureTrouble(env, undefined)).stuck, 1);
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
	it('a clear copy that could not leave the cache is not forgotten, and goes during a takedown and with the switch off too', async () => {
		for (const then of ['', 'takedown', 'off']) {
			const { env, ask, one, row, copies, decide, takedown } = await setup();
			await ask();
			const { version } = await decide(one().id, 'show');
			const clear = row().shown!;
			cloudflare = 500;
			assert.equal((await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW + 1)).applied, 'done', 'the picture is blurred');
			assert.deepEqual([row().state, row().shown, copies()], ['women', COPY, { 'blurred used': COPY, 'clear going': clear }], then);
			assert.deepEqual(await finishCopies(env, NOW + 2), { removed: 0, left: 0 }, 'not before its time');
			cloudflare = 200;
			if (then === 'takedown') takedown('user', OWNER);
			if (then === 'off') await setSwitch(env, false, 1);
			purged = [];
			assert.deepEqual(await finishCopies(env, NOW + 10 * 60_000), { removed: 1, left: 0 });
			assert.ok(purged.some((body) => body.includes(clear)));
			assert.deepEqual([[...env.MEDIA.store.keys()], copies()], [[shownPictureKey(COPY, 'jpg')], { 'blurred used': COPY }]);
		}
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
	it('while the switch is off nobody asks or decides, and nothing is carried out', async () => {
		const { env, ask, one, row, decide } = await setup();
		await ask();
		during(env.MEDIA, async () => { throw new Error('away'); });
		const { version, applied } = await decide(one().id, 'show');
		assert.equal(applied, 'due');
		await setSwitch(env, false, 1);
		await finishCorrections(env, NOW + 10 * 60_000);
		assert.deepEqual([one().apply, row().state], ['due', 'women']);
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
		const plan = (db.db.prepare(`EXPLAIN QUERY PLAN ${asked.find((sql) => sql.includes('picture_copies'))}`).all('[]') as { detail: string }[]).map((r) => r.detail).join();
		assert.match(plan, /SEARCH c USING PRIMARY KEY.*SEARCH p USING/);
		assert.equal((await storedUrls(env, [COPY], env.MEDIA_PUBLIC_HOST, 'https://images.test')).get(COPY), `https://images.test${PICTURE}`);
	});
	it('a picture whose check failed is shown again when its blur is undone, not left grey', async () => {
		const { env, row, one, decide } = await setup('failed');
		const { version } = await decide(await caseFor(env, 'picture', PICTURE), 'blur');
		assert.deepEqual(row(), { state: 'women', clear: 'private', shown: null });
		assert.equal((await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW + 1)).applied, 'done');
		const { state, clear, shown } = row();
		assert.deepEqual([state, clear], ['failed', 'private'], 'it can be checked again');
		assert.equal(new TextDecoder().decode(env.MEDIA.store.get(shownPictureKey(shown!, 'jpg'))), 'clear');
		await recheckFailed(env);
		assert.equal(row().state, 'waiting');
	});
	it('one that failed in the private folder is shown by its copy, which goes from every cache when a person blurs it', async () => {
		const { env, db, row, one, decide } = await setup();
		db.db.exec("UPDATE picture_blur SET state = 'waiting', shown_rev = NULL, shown_ext = NULL; DELETE FROM picture_copies");
		await savePictureResult(env, REV, { result: 'failed', reason: 'x' }, NOW);
		const copy = shownPictureKey(row().shown!, 'jpg');
		assert.equal(new TextDecoder().decode(env.MEDIA.store.get(copy)), 'clear');
		const id = await caseFor(env, 'picture', PICTURE);
		const shown = await decide(id, 'show');
		assert.deepEqual([shown.applied, row().state, shownPictureKey(row().shown!, 'jpg')], ['done', 'none', copy], 'it has its copy already');
		await undoDecision(env, { id, actorId: 'mod', version: shown.version }, NOW + 1);
		purged = [];
		await decide(id, 'blur');
		assert.deepEqual([row().state, row().shown, env.MEDIA.store.has(copy)], ['women', null, false]);
		assert.ok(purged.some((body) => body.includes(copy)));
	});
	it('all of it is blurred at once where there is no blurred copy, and it stays grey when that fails', async () => {
		const images = (side: number, text = 'tiny') => ({
			info: async () => ({ width: side, height: 5 }),
			input: (from: ReadableStream) => ({ transform: (how: object) => ({ output: async () => {
				assert.deepEqual([how, await new Response(from).text()], [{ width: 8, height: 8, fit: 'scale-down' }, 'clear']);
				return { image: () => new Response(text).body };
			} }) }),
		});
		for (const [binding, shown] of [[images(8), 'tiny'], [images(640), null], [{ input: () => { throw new Error('unreadable'); } }, null], [undefined, null]] as const) {
			const { env, row, one, decide } = await setup('none');
			env.IMAGES = binding;
			const { version, applied } = await decide(await caseFor(env, 'picture', PICTURE), 'blur');
			assert.deepEqual([applied, row().state, row().clear, stored.size], ['done', 'women', 'private', 0]);
			assert.equal(row().shown && new TextDecoder().decode(env.MEDIA.store.get(shownPictureKey(row().shown!, 'jpg'))), shown);
			assert.equal(env.MEDIA.store.size, shown ? 1 : 0, 'nothing else is left');
			await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW + 1);
			assert.equal(new TextDecoder().decode(env.MEDIA.store.get(shownPictureKey(row().shown!, 'jpg'))), 'clear');
		}
		// Too large, or too slow: nobody waits for it
		// The binding takes 20 MB
		for (const [binding, size] of [[{ info: async () => ({ width: 8, height: 5 }), input: () => ({ transform: () => ({ output: async () => ({ image: () => new Response('tiny').body }) }) }) }, 20_000_001], [{ ...images(8), input: () => ({ transform: () => ({ output: () => new Promise(() => undefined) }) }) }, 5]] as const) {
			const { env, row, decide } = await setup('none');
			env.IMAGES = binding;
			stored.set(`/zone${PICTURE}`, 'x'.repeat(size));
			const { setTimeout: real } = globalThis;
			globalThis.setTimeout = ((done: () => void, ms: number) => real(done, ms === 10_000 ? 1 : ms)) as never;
			try {
				assert.equal((await decide(await caseFor(env, 'picture', PICTURE), 'blur')).applied, 'done');
			} finally {
				globalThis.setTimeout = real;
			}
			assert.deepEqual([row().state, row().shown, env.MEDIA.store.size], ['women', null, 0]);
			stored.clear();
		}
		// Undone while the copy was made: it is not taken up
		const { env, row, one, decide } = await setup('none');
		env.IMAGES = images(8);
		const id = await caseFor(env, 'picture', PICTURE);
		during(env.MEDIA, async () => void (await env.SEARCH_DB.db.exec("UPDATE picture_blur SET state = 'none'")));
		await decide(id, 'blur');
		assert.deepEqual([row().shown, env.MEDIA.store.size], [null, 0]);
		assert.ok(one());
	});
	it('grey after a try that stopped: the next one makes the blurred copy', async () => {
		const { env, row, one, decide } = await setup('none');
		env.IMAGES = { info: async () => ({ width: 8, height: 5 }), input: () => ({ transform: () => ({ output: async () => ({ image: () => new Response('tiny').body }) }) }) };
		const id = await caseFor(env, 'picture', PICTURE);
		// The worker dies right after the picture was hidden
		const { prepare } = env.SEARCH_DB;
		env.SEARCH_DB.prepare = function (sql: string) { if (env.SEARCH_DB.db.prepare("SELECT 1 FROM picture_blur WHERE state = 'women'").get()) throw new Error('dead'); return prepare.call(this, sql); };
		await decide(id, 'blur').catch(() => undefined);
		env.SEARCH_DB.prepare = prepare;
		assert.deepEqual([row().state, row().shown], ['women', null]);
		await finishCorrections(env, NOW + 10 * 60_000);
		assert.equal(new TextDecoder().decode(env.MEDIA.store.get(shownPictureKey(row().shown!, 'jpg'))), 'tiny');
		assert.equal(one().apply, 'done');
	});
	it('`keep` on a picture whose check failed leaves it one that can be checked again', async () => {
		for (const clear of ['public', 'private'] as const) {
			const s = await setup(clear === 'public' ? 'failed' : 'women');
			if (clear === 'private') {
				s.db.db.exec("UPDATE picture_blur SET state = 'waiting', shown_rev = NULL, shown_ext = NULL; DELETE FROM picture_copies");
				await savePictureResult(s.env, REV, { result: 'failed', reason: 'x' }, NOW);
			}
			await s.decide(await caseFor(s.env, 'picture', PICTURE), 'keep');
			assert.equal(s.row().state, 'failed', clear);
			assert.equal(await recheckFailed(s.env), 1);
		}
	});
	it('a picture that was checked again since stays as the check left it: `keep`, its undo, and the undo of another decision', async () => {
		const women = { result: 'women' as const, bytes: new TextEncoder().encode('blurred').buffer as ArrayBuffer, ext: 'jpg' };
		const shownNow = (s: Awaited<ReturnType<typeof setup>>) => [s.row().state, new TextDecoder().decode(s.env.MEDIA.store.get(shownPictureKey(s.row().shown!, 'jpg')))];
		const checkAgain = async (s: Awaited<ReturnType<typeof setup>>) => {
			assert.equal(await recheckFailed(s.env), 1);
			assert.equal(await savePictureResult(s.env, REV, women, NOW), true);
		};
		// Undone after the check, or while it is looked at
		for (const early of [false, true]) {
			const s = await setup('failed');
			const { version } = await s.decide(await caseFor(s.env, 'picture', PICTURE), 'keep');
			if (!early) await checkAgain(s);
			else assert.equal(await recheckFailed(s.env), 1);
			assert.equal((await undoDecision(s.env, { id: s.one().id, actorId: 'mod', version }, NOW + 1)).applied, 'done');
			if (early) assert.equal(await savePictureResult(s.env, REV, women, NOW), true);
			await finishCorrections(s.env, NOW + DAY);
			assert.deepEqual(shownNow(s), ['women', 'blurred'], `early: ${early}`);
		}
		// Carried out only after it
		for (const [decision, after] of [['keep', 'women'], ['show', 'none']] as const) {
			const s = await setup('failed');
			const id = await caseFor(s.env, 'picture', PICTURE);
			const { batch } = s.env.SEARCH_DB;
			let stored = false;
			// The worker dies once the decision is stored
			s.env.SEARCH_DB.batch = async function (all: unknown[]) { if (stored) throw new Error('dead'); const done = await batch.call(this, all); stored = true; return done; };
			const { prepare } = s.env.SEARCH_DB;
			s.env.SEARCH_DB.prepare = function (sql: string) { if (stored) throw new Error('dead'); return prepare.call(this, sql); };
			await s.decide(id, decision).catch(() => undefined);
			Object.assign(s.env.SEARCH_DB, { batch, prepare });
			assert.equal(s.one().apply, 'due');
			await checkAgain(s);
			await finishCorrections(s.env, NOW + DAY);
			assert.deepEqual([s.one().apply, s.row().state], ['done', after], decision);
			if (decision === 'keep') assert.deepEqual(shownNow(s), ['women', 'blurred']);
			await undoDecision(s.env, { id, actorId: 'mod', version: s.one().version }, NOW + 1);
			assert.deepEqual(shownNow(s), ['women', 'blurred'], `${decision}, undone`);
		}
	});
	it('one that stayed grey is tried again a few times by the cron, while the switch is on', async () => {
		const tiny = { info: async () => ({ width: 8, height: 5 }), input: () => ({ transform: () => ({ output: async () => ({ image: () => new Response('tiny').body }) }) }) };
		let calls = 0;
		const broken = { input: () => { calls++; throw new Error('away'); } };
		const { env, db, row, decide } = await setup('none');
		env.IMAGES = broken;
		await decide(await caseFor(env, 'picture', PICTURE), 'blur');
		assert.deepEqual([calls, row().shown], [1, null]);
		assert.deepEqual(await finishGreyPictures(env, NOW), { made: 0, left: 0 }, 'not at once');
		await setSwitch(env, false, 1);
		await finishGreyPictures(env, NOW + DAY);
		assert.equal(calls, 1, 'nothing while it is off');
		await setSwitch(env, true, 2);
		for (let i = 1; i < 20; i++) await finishGreyPictures(env, NOW + i * DAY);
		assert.equal(calls, GREY_TRIES);
		db.db.exec('UPDATE picture_blur SET attempts = 1');
		let asks = 0;
		env.IMAGES = { ...tiny, input: () => (asks++, tiny.input()) };
		// Two at the same time: one asks for it
		const both = await Promise.all([finishGreyPictures(env, NOW + 30 * DAY), finishGreyPictures(env, NOW + 30 * DAY)]);
		assert.deepEqual([both[0].made + both[1].made, asks], [1, 1]);
		assert.equal(new TextDecoder().decode(env.MEDIA.store.get(shownPictureKey(row().shown!, 'jpg'))), 'tiny');
		// Never one that no person decided about
		db.db.exec("UPDATE picture_blur SET shown_rev = NULL, shown_ext = NULL, model = 'a check', attempts = 0, next_at = 0");
		env.IMAGES = broken;
		await finishGreyPictures(env, NOW + 40 * DAY);
		assert.equal(calls, GREY_TRIES);
		const asked: string[] = [];
		const { prepare } = env.SEARCH_DB;
		env.SEARCH_DB.prepare = function (sql: string) { asked.push(sql); return prepare.call(this, sql); };
		await finishGreyPictures(env, NOW);
		const plan = (db.db.prepare(`EXPLAIN QUERY PLAN ${asked.find((sql) => sql.includes("'person'"))}`).all(NOW) as { detail: string }[]).map((r) => r.detail).join();
		assert.match(plan, /idx_picture_blur_grey/);
	});
	it('a check that ends while somebody decides: the decision is refused, as they saw another picture', async () => {
		const s = await setup('failed');
		const id = await caseFor(s.env, 'picture', PICTURE);
		const { batch } = s.env.SEARCH_DB;
		s.env.SEARCH_DB.batch = async function (all: unknown[]) {
			s.env.SEARCH_DB.batch = batch;
			assert.equal(await recheckFailed(s.env), 1);
			assert.equal(await savePictureResult(s.env, REV, { result: 'women', bytes: new TextEncoder().encode('blurred').buffer as ArrayBuffer, ext: 'jpg' }, NOW), true);
			return batch.call(this, all);
		};
		await assert.rejects(s.decide(id, 'keep'), refused('changed'));
		assert.deepEqual([s.row().state, s.one().undo_json, s.one().target_json], ['women', null, null]);
	});
	it('a grey one under a takedown is left alone, takes no try and no place from another one', async () => {
		const { env, db, decide, takedown } = await setup('none');
		let calls = 0;
		env.IMAGES = { input: () => { calls++; throw new Error('away'); } };
		await decide(await caseFor(env, 'picture', PICTURE), 'blur');
		takedown('user', OWNER);
		assert.deepEqual(await finishGreyPictures(env, NOW + DAY), { made: 0, left: 0 });
		const { attempts, next_at } = db.db.prepare('SELECT attempts, next_at FROM picture_blur').get() as { attempts: number; next_at: number };
		assert.deepEqual([calls, attempts, next_at > NOW + DAY], [1, 1, true]);
		db.db.exec("DELETE FROM admin_jobs");
		await finishGreyPictures(env, NOW + 2 * DAY);
		assert.equal(calls, 2);
	});
	it('a blurred copy of a check that could not write its end is never shown as the clear one', async () => {
		const { env, db, row, decide } = await setup();
		db.db.exec("UPDATE picture_blur SET state = 'waiting', shown_rev = NULL, shown_ext = NULL; DELETE FROM picture_copies");
		const { batch } = env.SEARCH_DB;
		env.SEARCH_DB.batch = async () => { throw new Error('away'); };
		await assert.rejects(savePictureResult(env, REV, { result: 'women', bytes: new TextEncoder().encode('blurred').buffer as ArrayBuffer, ext: 'jpg' }, NOW), /away/);
		env.SEARCH_DB.batch = batch;
		await savePictureResult(env, REV, { result: 'failed', reason: 'x' }, NOW);
		await decide(await caseFor(env, 'picture', PICTURE), 'show');
		assert.equal(new TextDecoder().decode(env.MEDIA.store.get(shownPictureKey(row().shown!, 'jpg'))), 'clear');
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

describe('what an owner reads under the own picture', () => {
	it('asked, also after an undo, and corrected for two weeks', async () => {
		const { env, ask, one, decide, told } = await setup();
		const state = (now = NOW, who = OWNER) => ownerState(env, PICTURE, who, now);
		assert.equal(await state(), 'blurred');
		assert.equal(await state(NOW, 'usr_other'), null);
		await ask();
		assert.equal(await state(), 'asked');
		assert.equal(await state(NOW, 'usr_other'), null);
		const { version } = await decide(one().id, 'show');
		assert.equal(await state(), null, 'it is clear; why is told later');
		await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW + 1);
		assert.equal(await state(NOW + 2), 'asked');
		await decide(one().id, 'show');
		await told();
		assert.equal(await state(), 'corrected');
		assert.equal(await state(NOW + CORRECTED_SHOWN_MS), null);
	});
	it('a correction that is not carried out yet is not told as done', async () => {
		const { env, ask, one, decide } = await setup();
		await ask();
		env.MEDIA.put = async () => { throw new Error('away'); };
		assert.equal((await decide(one().id, 'show')).applied, 'due');
		assert.equal(await ownerState(env, PICTURE, OWNER, NOW), 'asked');
	});
	it('kept: no second time, but once more after somebody else had it blurred', async () => {
		const { env, ask, one, decide, told } = await setup();
		await ask();
		await decide(one().id, 'keep');
		assert.equal(await ownerState(env, PICTURE, OWNER, NOW), 'asked');
		assert.deepEqual(await ask(OWNER, 'show', NOW + 1), { result: 'joined' }, 'until they are told they have not used up their time');
		await told();
		assert.equal(await ownerState(env, PICTURE, OWNER, NOW), 'kept');
		await assert.rejects(ask(OWNER, 'show', NOW + 1), refused('already_decided'));
		const shown = await setup('none');
		await shown.ask('usr_other', 'blur');
		assert.equal(await ownerState(shown.env, PICTURE, OWNER, NOW), null, 'that somebody reported it is not told');
		shown.env.IMAGES = undefined;
		await shown.decide(shown.one().id, 'blur');
		assert.equal(await ownerState(shown.env, PICTURE, OWNER, NOW), 'blurred');
		await shown.ask(OWNER, 'show', NOW + 1);
		assert.equal(await ownerState(shown.env, PICTURE, OWNER, NOW + 1), 'asked');
		await shown.decide(shown.one().id, 'keep', NOW + 2);
		await shown.told(NOW + 2);
		assert.equal(await ownerState(shown.env, PICTURE, OWNER, NOW + 2), 'kept');
		await assert.rejects(shown.ask(OWNER, 'show', NOW + 3), refused('already_decided'));
	});
	it('only what the owner said, not what others did, and nothing of a file that was replaced', async () => {
		const { env, db, ask, one, decide } = await setup('none');
		await ask('usr_x', 'blur');
		env.IMAGES = undefined;
		await decide(one().id, 'blur');
		await ask('usr_y', 'blur', NOW + 1);
		db.db.prepare("INSERT INTO blur_requests (id, case_id, source, user_id, want, owner, round, created_at) VALUES ('other', ?, ?, 'usr_z', 'show', 0, 1, ?)").run(one().id, REV, NOW + 2);
		assert.equal(await ownerState(env, PICTURE, OWNER, NOW + 3), 'blurred');

		const replaced = await setup();
		await replaced.ask();
		await replaced.decide(replaced.one().id, 'keep');
		await replaced.told();
		assert.equal(await ownerState(replaced.env, PICTURE, OWNER, NOW + 1), 'kept');
		replaced.db.db.prepare("UPDATE picture_blur SET clear_rev = 'eeeeeeee22222222'").run();
		assert.equal(await ownerState(replaced.env, PICTURE, OWNER, NOW + 1), 'blurred');
		assert.deepEqual(await replaced.ask(OWNER, 'show', NOW + 1), { result: 'stored' });
	});
	it('is looked up for the owner alone', async () => {
		const { env } = await setup();
		const asked: string[] = [];
		const { prepare } = env.SEARCH_DB;
		env.SEARCH_DB.prepare = function (sql: string) { asked.push(sql); return prepare.call(this, sql); };
		assert.equal(await ownerState(env, PICTURE, 'usr_other', NOW), null);
		assert.equal(asked.length, 1);
	});
	it('nothing under a picture that waits, failed or has no woman', async () => {
		for (const state of ['waiting', 'failed', 'none'] as const) assert.equal(await ownerState((await setup(state)).env, PICTURE, OWNER, NOW), null, state);
	});
	it('a takedown is not to be told from the answers: they are the same as before it', async () => {
		const { env, ask, takedown, one } = await setup();
		takedown('user', OWNER);
		assert.equal(await ownerState(env, PICTURE, OWNER, NOW), 'blurred');
		assert.deepEqual(await ask(), { result: 'stored' });
		assert.equal(await ownerState(env, PICTURE, OWNER, NOW), 'asked');
		assert.deepEqual((await listCorrections(env, 'open')).items, [], 'the team is not shown it');
		await assert.rejects(readCorrection(env, one().id), refused('not_found'));
	});
});

describe('the notice to the owner who asked', () => {
	const POST = '/settings/public-profile';
	it('comes once, when the time for an undo is over, and says what the picture is then', async () => {
		for (const [decision, what] of [['show', 'blurPictureShown'], ['keep', 'blurPictureKept']] as const) {
			const { env, ask, one, decide, told } = await setup();
			await ask();
			assert.equal((await decide(one().id, decision)).tellsOwner, true);
			assert.equal((await readCorrection(env, one().id, NOW)).tellsOwner, true);
			assert.equal((await listCorrections(env, 'decided')).items[0]!.tellsOwner, true);
			assert.ok(TELL_MS > UNDO_MS);
			assert.deepEqual(await told(NOW - 1), [], 'nothing before');
			assert.deepEqual(await told(), [{ to: OWNER, what, url: POST }]);
			assert.deepEqual(await told(NOW + DAY), []);
			assert.equal((await readCorrection(env, one().id, NOW)).tellsOwner, false);
		}
	});
	it('nobody is told who did not ask that: a report of somebody else, one of the owner that a woman is not blurred, or no request', async () => {
		for (const asks of [['usr_x', 'blur'], [OWNER, 'blur'], null] as const) {
			const { env, ask, one, decide, told } = await setup('none');
			if (asks) await ask(...asks);
			assert.equal((await decide(await caseFor(env, 'picture', PICTURE, NOW), 'keep')).tellsOwner, false);
			assert.equal(one().tell_at, null);
			assert.deepEqual(await told(), []);
		}
		// Who asked before the channel was theirs, and an owner who asks after the decision
		const { env, db, ask, one, decide, told } = await setup();
		db.db.exec("UPDATE image_owners SET channel_id = 'ch1'");
		await env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'usr_channel' }));
		await ask();
		db.db.prepare("INSERT INTO blur_requests (id, case_id, source, user_id, want, owner, round, created_at) VALUES ('viewer', ?, ?, 'usr_channel', 'show', 0, 0, ?)").run(one().id, one().source, NOW);
		await decide(one().id, 'keep');
		db.db.exec("DELETE FROM blur_requests WHERE id = 'viewer'");
		await ask('usr_channel', 'show', NOW + 1);
		assert.deepEqual((await told()).map((t: any) => t.to), [OWNER]);
		db.db.prepare("UPDATE blur_requests SET owner = 0 WHERE user_id = 'usr_channel'").run();
		await decide(one().id, 'show', NOW + 2);
		assert.deepEqual((await told(NOW + 2)).map((t: any) => t.to), [OWNER]);
	});
	it('a decision that was undone tells nobody, and of two only the last one is told', async () => {
		const { env, ask, one, decide, told } = await setup();
		await ask();
		const { version } = await decide(one().id, 'show');
		await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW + 1);
		assert.equal((await readCorrection(env, one().id, NOW)).tellsOwner, false);
		assert.deepEqual(await told(NOW + 1), []);
		await decide(one().id, 'show', NOW + 2);
		await decide(one().id, 'keep', NOW + 60_000);
		assert.deepEqual(await told(NOW + 2), [], 'the time begins again with the second');
		await decide(one().id, 'blur', NOW + 70_000);
		assert.deepEqual(await told(NOW + 70_000), [{ to: OWNER, what: 'blurPictureKept', url: POST }]);
	});
	it('a later decision is told when it changes what they were told, and not otherwise', async () => {
		const { ask, one, decide, told } = await setup();
		await ask();
		const say = async (decision: Decision, now: number) => {
			await decide(one().id, decision, now);
			return (await told(now)).map((t: { what: string }) => t.what);
		};
		assert.deepEqual(await say('keep', NOW), ['blurPictureKept']);
		assert.deepEqual(await say('keep', NOW + DAY), []);
		assert.deepEqual(await say('show', NOW + 2 * DAY), ['blurPictureShown']);
		assert.deepEqual(await say('keep', NOW + 3 * DAY), []);
		assert.deepEqual(await say('blur', NOW + 4 * DAY), ['blurPictureBlurred'], 'it was clear before, so it does not "stay" blurred');
		assert.deepEqual(await say('keep', NOW + 5 * DAY), [], 'what was told is kept through a decision that tells nobody');
		assert.deepEqual(await say('keep', NOW + 6 * DAY), []);
	});
	it('blurred after they were told that it is shown: whether they may ask once more is said, when it is so', async () => {
		const { ask, one, decide, told } = await setup();
		const what = async (now: number) => (await told(now)).map((t: { what: string }) => t.what);
		await ask();
		await decide(one().id, 'show');
		assert.deepEqual(await what(NOW), ['blurPictureShown']);
		await ask('usr_x', 'blur', NOW + DAY);
		await decide(one().id, 'blur', NOW + DAY + 1);
		assert.deepEqual(await what(NOW + DAY + 1), ['blurPictureBlurredAsk']);
		assert.equal((await ask(OWNER, 'show', NOW + 2 * DAY)).result, 'stored', 'as the notice said');
		await decide(one().id, 'keep', NOW + 2 * DAY + 1);
		assert.deepEqual(await what(NOW + 2 * DAY + 1), ['blurPictureKept']);
		await assert.rejects(ask(OWNER, 'show', NOW + 3 * DAY), refused('already_decided'));
		// Shown after that, and reported and blurred once more: their one more time begins again only when it is shown
		await decide(one().id, 'show', NOW + 3 * DAY);
		assert.deepEqual(await what(NOW + 3 * DAY), ['blurPictureShown']);
		await ask('usr_y', 'blur', NOW + 4 * DAY);
		await decide(one().id, 'blur', NOW + 4 * DAY + 1);
		const [said] = await what(NOW + 4 * DAY + 1);
		const may = await ask(OWNER, 'show', NOW + 5 * DAY).then(() => true, () => false);
		assert.equal(said, may ? 'blurPictureBlurredAsk' : 'blurPictureBlurred', 'the notice and the door say the same');
	});
	it('each owner who asked, and none who is not one any more', async () => {
		const { env, db, ask, one, decide, told } = await setup();
		db.db.exec("UPDATE image_owners SET channel_id = 'ch1'");
		await env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'usr_channel' }));
		await ask();
		await ask('usr_channel');
		await decide(one().id, 'keep');
		const url = '/studio/ch1/content/posts';
		const all = await told();
		assert.deepEqual(all.sort((a: any, b: any) => a.to.localeCompare(b.to)), [{ to: 'usr_channel', what: 'blurPictureKept', url }, { to: OWNER, what: 'blurPictureKept', url }]);
		await decide(one().id, 'show', NOW + 1);
		await env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'usr_buyer' }));
		assert.deepEqual((await told(NOW + 1)).map((t: any) => t.to), [OWNER]);
	});
	it('what they were told is kept when a later decision reached nobody, as the channel was not theirs then', async () => {
		const { env, db, ask, one, decide, told } = await setup();
		db.db.exec("UPDATE image_owners SET channel_id = 'ch1'");
		const channelOf = (userId: string) => env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId }));
		await channelOf('usr_channel');
		await ask('usr_channel');
		await decide(one().id, 'keep');
		assert.equal((await told()).length, 1);
		await decide(one().id, 'show', NOW + DAY);
		await channelOf('usr_buyer');
		assert.deepEqual(await told(NOW + DAY), []);
		assert.equal(one().tell_at, null);
		await channelOf('usr_channel');
		await decide(one().id, 'blur', NOW + 2 * DAY);
		assert.deepEqual(await told(NOW + 2 * DAY), [], 'it is as they were told');
	});
	it('opens the place where the picture is', async () => {
		for (const [kind, channel, url] of [['post_image', 'ch1', '/studio/ch1/content/posts'], ['channel_avatar', 'ch1', '/studio/ch1/customisation/profile'], ['profile_avatar', null, POST]] as const) {
			const { db, ask, one, decide, told } = await setup();
			db.db.prepare('UPDATE image_owners SET kind = ?, channel_id = ?').run(kind, channel);
			await ask();
			await decide(one().id, 'keep');
			assert.deepEqual((await told()).map((t: any) => t.url), [url]);
		}
	});
	it('waits while it is not carried out, while the switch is off and while the queue is away', async () => {
		const { env, ask, one, decide, told } = await setup();
		await ask();
		const { put } = env.MEDIA;
		env.MEDIA.put = async () => { throw new Error('away'); };
		await decide(one().id, 'show');
		assert.deepEqual(await told(), []);
		assert.equal(await ownerState(env, PICTURE, OWNER, NOW), 'asked');
		env.MEDIA.put = put;
		await finishCorrections(env, NOW + DAY);
		await setSwitch(env, false, 1);
		assert.deepEqual(await told(NOW + DAY), []);
		await setSwitch(env, true, 2);
		const { send } = env.queue;
		env.queue.send = async () => { throw new Error('away'); };
		assert.deepEqual(await told(NOW + DAY), []);
		assert.equal(one().tell_at, NOW + DAY + TELL_MS + 10 * 60_000, 'again in ten minutes');
		env.queue.send = send;
		assert.deepEqual((await told(NOW + 2 * DAY)).map((t: any) => t.what), ['blurPictureShown']);
	});
	it('nobody is told about another picture, one that is gone, or after their account was erased; one under a takedown waits', async () => {
		const decided = async () => {
			const s = await setup();
			await s.ask();
			await s.decide(s.one().id, 'keep');
			return s;
		};
		const other = await decided();
		other.db.db.exec("UPDATE picture_blur SET clear_rev = 'eeeeeeee22222222'");
		assert.deepEqual(await other.told(), []);
		assert.equal(other.one().tell_at, null);
		const followed = await decided();
		followed.db.db.exec("UPDATE picture_blur SET clear_rev = 'eeeeeeee22222222'");
		await caseFor(followed.env, 'picture', PICTURE, NOW + 1);
		assert.deepEqual([followed.one().tell_at, followed.one().tell_json], [null, null]);
		const erased = await decided();
		await eraseCorrectionsOf(erased.db as never, OWNER);
		assert.deepEqual(await erased.told(), []);
		const held = await decided();
		held.takedown('user', OWNER);
		assert.deepEqual(await held.told(), []);
		held.db.db.exec('DELETE FROM admin_jobs');
		assert.equal((await held.told(NOW + DAY)).length, 1);
	});
	it('the same notice has one key, however often it is sent, and a new decision another one; it says which case it is about', async () => {
		const { env, ask, one, decide } = await setup();
		await ask();
		await decide(one().id, 'keep');
		const sent = async (now: number) => {
			await tellOwners(env, now + TELL_MS);
			return env.queue.messages.splice(0).map(({ payload: p }: any) => [p.dedupeKey, p.entityId]);
		};
		const { version } = one();
		const before = { ...one() };
		const first = await sent(NOW);
		assert.deepEqual(first, [[`blur:${one().id}:${version}`, one().id]]);
		// It was sent, but that was never written down
		env.SEARCH_DB.db.prepare('UPDATE blur_cases SET tell_at = ?, tell_json = ?').run(before.tell_at, before.tell_json);
		assert.deepEqual(await sent(NOW), first);
		await decide(one().id, 'show', NOW + DAY);
		assert.deepEqual(await sent(NOW + DAY), [[`blur:${one().id}:${one().version}`, one().id]]);
		assert.notEqual(one().version, version);
	});
	it('two runs at once tell it once, and a decision between the reading and the taking is not told too early', async () => {
		const twice = await setup();
		await twice.ask();
		await twice.decide(twice.one().id, 'keep');
		await Promise.all([tellOwners(twice.env, NOW + TELL_MS), tellOwners(twice.env, NOW + TELL_MS)]);
		assert.equal(twice.env.queue.messages.length, 1);
		// Same time, another decision: only the version tells them apart
		const { env, db, ask, one, decide, told } = await setup();
		await ask();
		await decide(one().id, 'keep');
		const prepare = db.prepare.bind(db);
		let once = true;
		db.prepare = ((sql: string) => {
			if (once && sql.startsWith('UPDATE blur_cases SET tell_at = ?3 WHERE')) {
				once = false;
				db.db.exec('UPDATE blur_cases SET version = version + 1');
			}
			return prepare(sql);
		}) as never;
		assert.deepEqual(await told(), []);
		assert.equal(once, false);
		assert.equal(one().tell_at, NOW + TELL_MS, 'the next run has it');
		assert.equal((await told()).length, 1);
	});
	describe('one that can not be sent', () => {
		const MINUTES = 10 * 60_000;
		const failing = async () => {
			const s = await setup();
			s.env.ERRORS_INGEST_URL = 'https://errors.test/ingest';
			s.env.INTERNAL_API_KEY = 'k';
			await s.ask();
			await s.decide(s.one().id, 'keep');
			const { send } = s.env.queue;
			const away = (is: boolean) => (s.env.queue.send = is ? async () => { throw new Error('away'); } : send);
			away(true);
			const reported = async () => (await new Promise((done) => setTimeout(done, 5)), errors.splice(0));
			const tries = async (n: number, from = 0) => { for (let i = from; i < from + n; i++) await tellOwners(s.env, NOW + TELL_MS + i * MINUTES); };
			const key = `blur-notice:${s.one().id}`;
			await reported();
			return { ...s, away, reported, tries, key };
		};
		it('does not stop the next one', async () => {
			const s = await failing();
			s.db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, shown_rev, shown_ext, created_at, updated_at) SELECT '/b.jpg', state, clear, 'bbbbbbbb11111111', ext, 'dddddddd11111111', shown_ext, 1, 1 FROM picture_blur").run();
			s.db.db.prepare("INSERT INTO image_owners (path, kind, owner_id, channel_id, created_at) VALUES ('/b.jpg', 'post_image', 'usr_b', NULL, '2026-12-01T00:00:00.000+00:00')").run();
			s.env.MEDIA_PRIVATE.store.set(clearPictureKey({ clearRev: 'bbbbbbbb11111111', ext: 'jpg' }), 'clear');
			await s.ask('usr_b', 'show', NOW, '/b.jpg');
			const b = s.db.db.prepare("SELECT id, version FROM blur_cases WHERE subject = '/b.jpg'").get() as { id: string; version: number };
			await decideCorrection(s.env, { ...b, actorId: 'mod', decision: 'keep' }, NOW + 1);
			const real = MemoryQueue.prototype.send;
			s.env.queue.send = async function (m: any) {
				if (m.payload.recipientUserId === OWNER) throw new Error('away');
				return real.call(this, m);
			};
			assert.deepEqual((await s.told(NOW + 1)).map((t: any) => t.to), ['usr_b']);
			// Also when not even the failure can be written down: then the run itself fails, after the last one
			await decideCorrection(s.env, { id: b.id, actorId: 'mod', decision: 'show', version: b.version + 1 }, NOW + DAY);
			const prepare = s.db.prepare.bind(s.db);
			s.db.prepare = ((sql: string) => {
				if (sql.includes("'$.failed', ?3")) throw new Error('no database');
				return prepare(sql);
			}) as never;
			await assert.rejects(tellOwners(s.env, NOW + DAY + TELL_MS), /no database/);
			assert.deepEqual(s.env.queue.messages.map(({ payload: p }: any) => p.recipientUserId), ['usr_b']);
		});
		it('"Send again" waits while the decision is not carried out', async () => {
			const s = await setup();
			await s.ask();
			s.env.MEDIA.put = async () => { throw new Error('away'); };
			await s.decide(s.one().id, 'show');
			assert.equal(s.one().apply, 'due');
			assert.equal(await retryNotice(s.env, s.one().id, NOW + TELL_MS), 'waits');
			assert.equal(s.one().tell_at, NOW + TELL_MS);
		});
		it('is one item for the team after three tries in a row, and after every three more, should the report be lost; it goes when the notice was sent', async () => {
			const s = await failing();
			await s.tries(TELL_TRIES - 1);
			assert.deepEqual(await s.reported(), [], 'it may pass');
			await s.tries(TELL_TRIES, TELL_TRIES - 1);
			const [item, ...more] = await s.reported();
			assert.deepEqual(more, [], 'not with every try');
			await s.tries(1, 2 * TELL_TRIES - 1);
			assert.deepEqual((await s.reported()).map((again) => again.key), [item.key]);
			assert.deepEqual([item.key, item.itemType, item.itemId, item.retryLabel], [s.key, 'blur-case', s.one().id, 'Send again']);
			assert.deepEqual(item.retry, { kind: 'service', service: 'api-videos', path: '/internal/blur-corrections/notices/retry', body: { id: s.one().id } });
			s.away(false);
			await s.tries(1, 2 * TELL_TRIES);
			assert.equal(s.env.queue.messages.length, 1);
			assert.deepEqual(await s.reported(), [`gone ${s.key}`]);
		});
		it('another decision or an undo takes the item away and begins to count again', async () => {
			for (const undo of [false, true]) {
				const s = await failing();
				if (undo) s.db.db.exec('UPDATE blur_cases SET undo_json = undo_json');
				await s.tries(TELL_TRIES);
				await s.reported();
				if (undo) await undoDecision(s.env, { id: s.one().id, actorId: 'mod', version: s.one().version }, NOW + 1);
				else await s.decide(s.one().id, 'keep', NOW + 1);
				assert.deepEqual(await s.reported(), [`gone ${s.key}`]);
				assert.equal(JSON.parse(s.one().tell_json ?? '{}').failed, undefined);
			}
		});
		it('the item goes as soon as another file is there, whoever finds that first', async () => {
			for (const first of ['open', 'ask', 'read'] as const) {
				const s = await failing();
				await s.tries(TELL_TRIES);
				await s.reported();
				s.db.db.exec("UPDATE picture_blur SET clear_rev = 'eeeeeeee22222222'");
				if (first === 'open') await caseFor(s.env, 'picture', PICTURE, NOW + 1);
				else if (first === 'ask') await s.ask(OWNER, 'show', NOW + 1);
				else await readCorrection(s.env, s.one().id, NOW + 1);
				assert.deepEqual(await s.reported(), [`gone ${s.key}`], first);
				await caseFor(s.env, 'picture', PICTURE, NOW + 2);
				assert.deepEqual(await s.reported(), [], 'once');
			}
		});
		it('no item about a decision that another one took the place of during the last try', async () => {
			const s = await failing();
			await s.tries(TELL_TRIES - 1);
			s.env.queue.send = async () => {
				s.away(true);
				await s.decide(s.one().id, 'keep', NOW + DAY);
				throw new Error('away');
			};
			await s.tries(1, TELL_TRIES - 1);
			assert.deepEqual(await s.reported(), [`gone ${s.key}`]);
			assert.equal(JSON.parse(s.one().tell_json).failed, undefined);
		});
		it('what only waits is no failure: a takedown, for days', async () => {
			const s = await failing();
			s.away(false);
			s.takedown('user', OWNER);
			await s.tries(6);
			assert.deepEqual([await s.reported(), s.env.queue.messages.length, JSON.parse(s.one().tell_json).failed], [[], 0, undefined]);
			assert.equal(await retryNotice(s.env, s.one().id, NOW + TELL_MS + DAY), 'waits');
		});
		it('"Send again" sends it at once, says when it failed or waits, and sends nothing before its time', async () => {
			const s = await failing();
			const app = createBlurCorrectionsInternalRouter();
			const again = (body: object) => app.request('/notices/retry', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }, s.env);
			const now = Date.now;
			Date.now = () => NOW + TELL_MS + 2 * MINUTES + 1000;
			try {
				await s.tries(TELL_TRIES);
				assert.equal((await again({ id: s.one().id })).status, 503);
				s.away(false);
				assert.equal((await again({ id: s.one().id })).status, 200);
				assert.equal(s.env.queue.messages.splice(0).length, 1);
				assert.equal((await again({ id: s.one().id })).status, 200, 'it was sent already');
				await s.decide(s.one().id, 'show', Date.now());
				assert.equal((await again({ id: s.one().id })).status, 409, 'it can still be undone');
				assert.equal(s.env.queue.messages.length, 0);
				assert.deepEqual([(await again({ id: 'nobody' })).status, (await again({})).status], [200, 400], 'a case that is gone is over');
				await setSwitch(s.env, false, 1);
				const off = await again({ id: s.one().id });
				assert.match(await off.text(), /off/);
				assert.notEqual(off.status, 200);
			} finally {
				Date.now = now;
			}
		});
	});
	it('the cover of a video opens the video, and the Studio when that is gone', async () => {
		const COVER = '/thumbnails/v1/c.jpg';
		for (const [gone, url] of [[false, '/studio/video/v1/edit'], [true, '/studio']] as const) {
			const { env, db, ask, one, decide, told } = await setup();
			db.db.prepare('UPDATE picture_blur SET path = ?').run(COVER);
			db.db.prepare("UPDATE image_owners SET path = ?, kind = 'video_thumbnail', channel_id = 'ch1'").run(COVER);
			await env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', userId: OWNER })));
			await ask(OWNER, 'show', NOW, COVER);
			await decide(one().id, 'keep');
			if (gone) await env.videos.delete('v1');
			assert.deepEqual((await told()).map((t: any) => t.url), [url]);
		}
	});
	it('the cron tells it every minute, after what was decided is carried out, and a run that fails is reported', () => {
		const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
		assert.match(index, /finishCorrections\(env as never\)[^;]*\.then\(\(\) => tellOwners\(env as never, Date\.now\(\), ctx\)\)[^;]*\.catch\(/);
	});
	it('a decision that comes while it is being told is told at its own time', async () => {
		const { env, ask, one, decide, told } = await setup();
		await ask();
		await decide(one().id, 'keep');
		const { send } = env.queue;
		env.queue.send = async function (message: unknown) {
			env.queue.send = send;
			await decide(one().id, 'show', NOW + TELL_MS);
			return send.call(env.queue, message);
		};
		assert.deepEqual((await told()).map((t: any) => t.what), ['blurPictureKept']);
		assert.deepEqual((await told(NOW + TELL_MS)).map((t: any) => t.what), ['blurPictureShown']);
	});
});

describe('videos', () => {
	const blurred = { rev: 'ffffffff11111111', access: 'priv' };
	async function withVideo(womenBlur: object = { of: REV, result: 'none' }, more: object = {}) {
		const s = await setup();
		const video = videoFixture({ id: 'v1', userId: OWNER, uploadStatus: 'ready', isPublic: true, r2: { status: 'ready', rev: REV, access: 'priv' }, womenBlur, ...more }) as any;
		await s.env.videos.put('v1', JSON.stringify(video));
		const read = async () => JSON.parse(await (await s.env.videos.get('v1')).text());
		const report = (userId: string, now = NOW) => requestCorrection(s.env, { kind: 'video', subject: 'v1', userId, want: 'blur' }, now);
		return { ...s, video, read, report };
	}
	it('a decision is written to the record', async () => {
		const { env, read, decide, one } = await withVideo({ of: REV, result: 'women', blurred });
		const id = await caseFor(env, 'video', 'v1');
		assert.equal((await decide(id, 'show')).applied, 'done');
		assert.equal((await read()).womenBlur.result, 'none');
		assert.equal(blurPlay(await read()).play, 'clear');
		await assert.rejects(decide(id, 'blur'), refused('no_place'), 'a video is never blurred as a whole');
	});
	it('a report joins the list and changes nothing by itself, before a decision and after it', async () => {
		for (const womenBlur of [{ of: REV, result: 'women', blurred }, { of: REV, result: 'none' }]) {
			const { env, report, read, decide, one } = await withVideo(womenBlur);
			assert.deepEqual(await report('a'), { result: 'stored' });
			assert.deepEqual((await read()).womenBlur, womenBlur);
			assert.equal((await listCorrections(env, 'open')).items.length, 1);
			await decide(one().id, 'keep');
			assert.equal((await read()).womenBlur.result, womenBlur.result);
			const before = JSON.stringify((await read()).womenBlur);
			assert.deepEqual(await report('b'), { result: 'stored' });
			assert.equal(JSON.stringify((await read()).womenBlur), before);
			assert.equal((await listCorrections(env, 'open')).items.length, 1);
		}
	});
	it('a report about a video nobody checked waits in the list: opening it puts its check first, and no decision closes it before that', async () => {
		const { env, db, report, one } = await withVideo(undefined, { womenBlur: undefined });
		const queue = () => db.db.prepare('SELECT state, rank FROM video_blur').all().map((row) => ({ ...(row as object) }));
		assert.deepEqual(await report('a'), { result: 'stored' });
		assert.equal((await listCorrections(env, 'open')).items.length, 1);
		assert.deepEqual(queue(), [], 'a report alone puts nothing first');
		assert.equal((await readCorrection(env, one().id, NOW)).video!.check, 'waiting');
		assert.deepEqual(queue(), [{ state: 'waiting', rank: 1 }]);
		db.db.exec('DELETE FROM video_blur');
		for (const decision of ['show', 'keep', 'people'] as const) {
			const people = decision === 'people' ? { people: [], marks: [{ fromMs: 0, toMs: 2000, box: [0, 0, 0.5, 0.5] as [number, number, number, number] }] } : undefined;
			await assert.rejects(decideCorrection(env, { id: one().id, actorId: 'mod', decision, version: one().version, people }, NOW), refused('not_checked'), decision);
			assert.deepEqual([one().status, one().decisions, queue()], ['open', 0, [{ state: 'waiting', rank: 1 }]], decision);
		}
		await saveVideoCheck(env, 'v1', { of: REV, result: 'none' }, NOW);
		assert.equal((await readCorrection(env, one().id, NOW)).video!.check, 'done');
		assert.deepEqual([one().status, (await listCorrections(env, 'open')).items[0]!.blur], ['open', 1]);
	});
	it('opening a case puts no check first while the switch is off, and a queue that is away does not close it', async () => {
		const { env, db, report, one } = await withVideo(undefined, { womenBlur: undefined });
		await report('a');
		await setSwitch(env, false, 1);
		assert.equal((await readCorrection(env, one().id, NOW)).video!.check, 'waiting');
		assert.equal((db.db.prepare('SELECT COUNT(*) AS n FROM video_blur').get() as { n: number }).n, 0);
		await setSwitch(env, true, 2);
		const { prepare } = env.SEARCH_DB;
		env.SEARCH_DB.prepare = function (sql: string) { if (sql.includes('INSERT INTO video_blur')) throw new Error('away'); return prepare.call(this, sql); };
		assert.equal((await readCorrection(env, one().id, NOW)).id, one().id);
	});
	it('a new file starts again, and a decision about the old one changes nothing', async () => {
		const { env, video, decide, one, read } = await withVideo();
		const id = await caseFor(env, 'video', 'v1');
		await env.videos.put('v1', JSON.stringify({ ...video, uploadRound: 1, womenBlur: { of: 'bbbbbbbb22222222', result: 'women' } }));
		await assert.rejects(decide(id, 'show'), refused('changed'));
		assert.equal(await caseFor(env, 'video', 'v1'), id);
		assert.deepEqual([one().of_rev, one().decisions], ['bbbbbbbb22222222', 0]);
		assert.equal((await read()).womenBlur.result, 'women');
	});
	it('a new encode of the same file keeps what was asked and decided', async () => {
		const { env, video, decide, one, report, read } = await withVideo({ of: REV, result: 'women', blurred });
		await report('a');
		await decide(one().id, 'keep');
		const next = { of: 'bbbbbbbb22222222', result: 'women', blurred };
		await env.videos.put('v1', JSON.stringify({ ...video, r2: { ...video.r2, rev: next.of }, womenBlur: next }));
		assert.deepEqual(await report('a'), { result: 'joined' });
		assert.deepEqual(await report('b'), { result: 'stored' });
		assert.equal(blurPlay(await read()).play, 'blurred');
		assert.deepEqual([one().of_rev, one().decisions, one().decision, one().apply], [next.of, 1, 'keep', 'moot']);
		assert.ok((await decide(one().id, 'show')).applied === 'done', 'and it can be decided about');
	});
	it('`keep` leaves a newer answer of the check', async () => {
		const { env, report, read, decide, one } = await withVideo();
		await report('a');
		await env.videos.put('v1', JSON.stringify({ ...(await read()), womenBlur: { of: REV, result: 'women', blurred } }));
		await decide(one().id, 'keep');
		assert.equal(blurPlay(await read()).play, 'blurred');
	});
	it('a decision and its undo never bring back an older place of the versions', async () => {
		const { env, one, decide, read } = await withVideo({ of: REV, result: 'women', blurred });
		const { version } = await decide(await caseFor(env, 'video', 'v1'), 'show');
		const now = await read();
		const { decided, ...saved } = now.womenBlur;
		assert.deepEqual(saved, { of: REV, blurred, result: 'none' });
		assert.equal(decided, version);
		now.womenBlur.blurred.access = 'pub';
		await env.videos.put('v1', JSON.stringify(now));
		await undoDecision(env, { id: one().id, actorId: 'mod', version }, NOW);
		assert.deepEqual((await read()).womenBlur, { of: REV, blurred: { ...blurred, access: 'pub' }, result: 'women', decided: version + 1 });
	});
	it('one that is only counted keeps the time as well', async () => {
		const { env, db } = await withVideo();
		const at = (userId: string) => requestCorrection(env, { kind: 'video', subject: 'v1', userId, want: 'blur', atMs: 5000 }, NOW);
		for (let i = 0; i <= REQUESTS_A_FILE; i++) await at(`usr_${i}`);
		const [first, last] = [await correctionsAskedBy(db as never, 'usr_0'), await correctionsAskedBy(db as never, `usr_${REQUESTS_A_FILE}`)];
		assert.equal(first[0]!.atMs, 5000);
		assert.deepEqual(last, first);
	});
	it('twenty who say there is no woman take no place of one who says she is not blurred', async () => {
		const { env, report, count } = await withVideo({ of: REV, result: 'women', blurred });
		for (let i = 0; i < REQUESTS_A_FILE + 1; i++) await requestCorrection(env, { kind: 'video', subject: 'v1', userId: `x${i}`, want: 'show' }, NOW);
		assert.equal(count('blur_requests WHERE round >= 0'), REQUESTS_A_FILE);
		assert.deepEqual(await report('real'), { result: 'stored' });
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
			const { env, one, read, decide } = await withVideo({ of: REV, result: 'women', blurred });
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
		const { env, decide, one, read } = await withVideo({ of: REV, result: 'women', blurred });
		const id = await caseFor(env, 'video', 'v1');
		const put = env.videos.put.bind(env.videos);
		during(env.videos, async () => put('v1', JSON.stringify({ ...(await read()), womenBlur: { of: 'bbbbbbbb22222222' } })));
		await decide(id, 'show');
		assert.deepEqual((await read()).womenBlur, { of: 'bbbbbbbb22222222' });
		assert.equal(one().apply, 'moot');
	});
	it('an older decision that lands late does not replace a newer one, also before the newer one has ended', async () => {
		const { env, one, decide, read } = await withVideo({ of: REV, result: 'women', blurred });
		const id = await caseFor(env, 'video', 'v1');
		let seen = '';
		during(env.videos, async () => {
			await undoDecision(env, { id, actorId: 'mod2', version: one().version }, NOW);
			// Another worker takes over after the claim ran out, writes, and is still not done when the first one goes on
			const { batch } = env.SEARCH_DB;
			env.SEARCH_DB.batch = async () => { throw new Error('not ended yet'); };
			await finishCorrections(env, NOW + 10 * 60_000).catch(() => undefined);
			env.SEARCH_DB.batch = batch;
			seen = blurPlay(await read()).play;
		});
		await decide(id, 'show');
		assert.equal(seen, 'blurred');
		assert.equal(blurPlay(await read()).play, 'blurred');
		await finishCorrections(env, NOW + 60 * 60_000);
		assert.deepEqual([one().apply, blurPlay(await read()).play], ['done', 'blurred']);
	});
	it('a Studio edit is other content: what was decided about the one before does not count', async () => {
		const { env, decide, read, report, one } = await withVideo({ of: REV, result: 'women', blurred });
		await report('a');
		await decide(one().id, 'show');
		await env.videos.put('v1', JSON.stringify({ ...(await read()), studioMedia: { active: 'edit1' }, womenBlur: { of: REV, result: 'women', blurred } }));
		assert.deepEqual(await report('a'), { result: 'stored' });
		assert.deepEqual([one().source, one().decisions], ['0:edit1', 0]);
	});
	describe("a check's answer", () => {
		const NEXT = 'bbbbbbbb22222222';
		const encoded = async (s: Awaited<ReturnType<typeof withVideo>>) => s.env.videos.put('v1', JSON.stringify({ ...(await s.read()), r2: { status: 'ready', rev: NEXT, access: 'priv' } }));
		const check = (s: Awaited<ReturnType<typeof withVideo>>, result: 'women' | 'none', of = NEXT) => saveVideoCheck(s.env, 'v1', { of, result, ...(result === 'women' ? { blurred } : {}) } as never, NOW);
		it('is written as it is where nobody asked, and only for an encode the video has', async () => {
			const s = await withVideo();
			assert.equal(await check(s, 'women'), 'other');
			await encoded(s);
			assert.equal(await check(s, 'women'), 'written');
			assert.deepEqual((await s.read()).womenBlur, { of: NEXT, blurred, result: 'women' });
			assert.equal(s.count('blur_cases'), 0);
			await s.env.videos.put('v1', JSON.stringify({ ...(await s.read()), isDeleted: true }));
			assert.equal(await check(s, 'none'), 'held');
		});
		it('never replaces what a person decided about the same content', async () => {
			for (const [decision, answer, plays] of [['show', 'women', 'clear'], ['keep', 'none', 'blurred']] as const) {
				const s = await withVideo({ of: REV, result: 'women', blurred });
				await s.decide(await caseFor(s.env, 'video', 'v1'), decision);
				await encoded(s);
				await check(s, answer);
				assert.equal(blurPlay(await s.read()).play, plays, decision);
				await check(s, answer);
				assert.equal(blurPlay(await s.read()).play, plays, `${decision}, checked again`);
			}
		});
		it('a decision while it is being written wins', async () => {
			const s = await withVideo({ of: REV, result: 'women', blurred });
			const id = await caseFor(s.env, 'video', 'v1');
			during(s.env.videos, () => s.decide(id, 'show'));
			await check(s, 'women', REV);
			assert.equal(blurPlay(await s.read()).play, 'clear');
		});
		it('of a new encode that brings no version leaves the one there is, until it says that there is no woman', async () => {
			const old = { rev: 'eeeeeeee11111111', access: 'priv' };
			for (const womenBlur of [{ of: REV, result: 'women', blurred: old }, { of: REV, result: 'women', blurred: old, source: '1' }]) {
				const s = await withVideo(womenBlur, 'source' in womenBlur ? { uploadRound: 1 } : {});
				await encoded(s);
				for (const found of [{ result: 'women' }, {}]) {
					await saveVideoCheck(s.env, 'v1', { of: NEXT, ...found } as never, NOW);
					assert.deepEqual((await s.read()).womenBlur, { ...womenBlur, of: NEXT }, JSON.stringify(found));
					assert.equal(blurPlay(await s.read()).play, 'blurred');
				}
				await check(s, 'women');
				assert.equal((await s.read()).womenBlur.blurred.rev, blurred.rev);
				await check(s, 'none');
				assert.equal((await s.read()).womenBlur.blurred, undefined);
			}
		});
		it('of another file or a Studio edit drops the version of the one before, also when it brings none', async () => {
			for (const other of [{ uploadRound: 1 }, { studioMedia: { active: 'edit1' } }]) {
				const s = await withVideo({ of: REV, result: 'women', blurred });
				await s.env.videos.put('v1', JSON.stringify({ ...(await s.read()), ...other, r2: { status: 'ready', rev: NEXT, access: 'priv' } }));
				await saveVideoCheck(s.env, 'v1', { of: NEXT, result: 'women' }, NOW);
				assert.equal((await s.read()).womenBlur.blurred, undefined);
				assert.equal(blurPlay(await s.read()).play, 'clear');
			}
		});
		it('that failed is not what the undo of a decision goes back to', async () => {
			const s = await withVideo({ of: REV, result: 'women', blurred });
			const id = await caseFor(s.env, 'video', 'v1');
			await s.decide(id, 'keep');
			await saveVideoCheck(s.env, 'v1', { of: REV }, NOW);
			await undoDecision(s.env, { id, actorId: 'mod', version: s.one().version }, NOW + 1);
			assert.equal(blurPlay(await s.read()).play, 'blurred');
		});
		it('about the encode before does not replace the one about this encode', async () => {
			const s = await withVideo({ of: REV });
			await s.env.videos.put('v1', JSON.stringify({ ...(await s.read()), r2: { status: 'ready', rev: NEXT, access: 'priv', previous: { rev: REV } } }));
			assert.equal(await check(s, 'women', REV), 'written', 'until there is one');
			assert.equal(await check(s, 'none'), 'written');
			assert.equal(await check(s, 'women', REV), 'other');
			assert.deepEqual((await s.read()).womenBlur, { of: NEXT, result: 'none' });
		});
		it('since the only decision is what its undo goes back to', async () => {
			for (const [later, plays] of [['women', 'blurred'], ['none', 'clear']] as const) {
				const s = await withVideo({ of: REV, blurred, result: later === 'women' ? 'none' : 'women' });
				const id = await caseFor(s.env, 'video', 'v1');
				await s.decide(id, 'keep');
				await check(s, later, REV);
				await undoDecision(s.env, { id, actorId: 'mod', version: s.one().version }, NOW + 1);
				assert.equal(blurPlay(await s.read()).play, plays);
			}
			// The undo of a second decision goes back to the first one
			const second = await withVideo({ of: REV, blurred, result: 'women' });
			const id = await caseFor(second.env, 'video', 'v1');
			await second.decide(id, 'show');
			await second.decide(id, 'keep');
			await check(second, 'women', REV);
			await undoDecision(second.env, { id, actorId: 'mod', version: second.one().version }, NOW + 1);
			assert.equal(blurPlay(await second.read()).play, 'clear');
		});
		it('that names its version as undefined keeps the one there is', async () => {
			const s = await withVideo({ of: REV, result: 'women', blurred });
			await saveVideoCheck(s.env, 'v1', { of: REV, result: 'women', blurred: undefined } as never, NOW);
			assert.deepEqual((await s.read()).womenBlur.blurred, blurred);
		});
		it('of other content starts again', async () => {
			const s = await withVideo({ of: REV, result: 'women', blurred });
			await s.decide(await caseFor(s.env, 'video', 'v1'), 'show');
			await s.env.videos.put('v1', JSON.stringify({ ...(await s.read()), studioMedia: { active: 'edit1' } }));
			await encoded(s);
			await check(s, 'women');
			assert.equal(blurPlay(await s.read()).play, 'blurred');
		});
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
	it('a request of an erased account stays in an open case as one of nobody', async () => {
		const { env, db } = await setup();
		const video = videoFixture({ id: 'v1', userId: OWNER, uploadStatus: 'ready', isPublic: true, r2: { status: 'ready', rev: REV, access: 'priv' }, womenBlur: { of: REV, result: 'none' } });
		await env.videos.put('v1', JSON.stringify(video));
		for (const userId of ['usr_x']) await requestCorrection(env, { kind: 'video', subject: 'v1', userId, want: 'blur' }, NOW);
		await eraseCorrectionsOf(db as never, 'usr_x');
		const [item] = (await listCorrections(env, 'open')).items;
		assert.equal(item!.blur, 1);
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
	it('a mark needs a place, and a time of a second to ten minutes', async () => {
		const { env, ask, one } = await setup();
		await ask();
		const box = [0.4, 0.1, 0.6, 0.9];
		const status = async (mark: object) => (await createBlurCorrectionsInternalRouter().request(`/${one().id}/decision`, post({ actorId: 'mod', decision: 'people', version: 99, people: { people: [], marks: [mark] } }), env)).status;
		for (const mark of [{ fromMs: 0, toMs: 20_000 }, { fromMs: 0, toMs: 999, box }, { fromMs: 0, toMs: 600_001, box }, { fromMs: 5000, toMs: 1000, box }, { fromMs: -1, toMs: 5000, box }, { box },
			{ fromMs: 0, toMs: 5000, box: [0.6, 0.1, 0.4, 0.9] }, { fromMs: 0, toMs: 5000, box: [0.4, 0.5, 0.6, 0.5] }]) assert.equal(await status(mark), 400, JSON.stringify(mark));
		// Past the checks of its form: refused for its old version
		for (const mark of [{ fromMs: 0, toMs: 1000, box }, { fromMs: 0, toMs: 600_000, box: [0, 0, 1, 0.8] }]) assert.equal(await status(mark), 409);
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
	it('what may not be shown takes no place of what may, and it does not end the list', async () => {
		const { env, db, takedown } = await setup('none');
		const picture = (i: number) => db.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'none', 'public', ?, 'jpg', 1, 1)").run(`/p${i}.jpg`, `dddddddd00000${100 + i}`);
		const report = (kind: 'picture' | 'video', subject: string, i: number) => requestCorrection(env, { kind, subject, userId: `u${i}`, want: 'blur' }, NOW + i);
		for (let i = 0; i < 100; i++) {
			picture(i);
			db.db.prepare("INSERT INTO image_owners (path, kind, owner_id, channel_id, created_at) VALUES (?, 'post_image', 'usr_held', NULL, '2026-12-01T00:00:00.000+00:00')").run(`/p${i}.jpg`);
			await report('picture', `/p${i}.jpg`, i);
		}
		takedown('user', 'usr_held');
		// One that is gone is known only after it was looked for
		for (let i = 100; i < 140; i++) {
			picture(i);
			await report('picture', `/p${i}.jpg`, i);
			db.db.prepare('DELETE FROM picture_blur WHERE path = ?').run(`/p${i}.jpg`);
		}
		await env.videos.put('v9', JSON.stringify(videoFixture({ id: 'v9', userId: 'u', r2: { status: 'ready', rev: REV, access: 'priv' } } as never)));
		await report('video', 'v9', 140);
		await env.videos.put('v9', JSON.stringify(videoFixture({ id: 'v9', userId: 'u', isDeleted: true, r2: { status: 'ready', rev: REV, access: 'priv' } } as never)));
		db.db.prepare("INSERT OR REPLACE INTO content_ownership (kind, id, is_deleted) VALUES ('video', 'v9', 1)").run();
		for (let i = 141; i < 173; i++) {
			picture(i);
			await report('picture', `/p${i}.jpg`, i);
		}
		const read: string[] = [];
		const { get } = env.videos;
		env.videos.get = async function (key: string) { read.push(key); return get.call(this, key); };
		const first = await listCorrections(env, 'open');
		assert.ok(!read.includes('v9'), 'the database knows that it is in the trash');
		assert.deepEqual([first.items.length, first.items[0]!.subject], [30, '/p141.jpg']);
		const second = await listCorrections(env, 'open', first.next!);
		assert.deepEqual([second.items.map((i) => i.subject), second.next], [['/p171.jpg', '/p172.jpg'], null]);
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
		await assert.rejects(ask('usr_other'), refused('not_owner'), 'who asks is answered as before it');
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
	'lib/media/video-blur-make.ts',
	'lib/media/video-blur-queue.ts',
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
	'lib/audio-tracks/service.ts',
	'lib/media/blur-corrections.ts',
	'lib/media/blur-guard.ts',
	'lib/media/providers/types.ts',
	'lib/media/r2-delivery.ts',
	'lib/media/video-blur-answer.ts',
	'lib/media/video-blur-make.ts',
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
		assert.deepEqual(withAll(/\berasing\b/, /\bdeletePictureFile\b/), ['lib/media/picture-blur.ts', 'lib/media/picture-files.ts', 'lib/media/picture-state.ts'], 'nobody else passes the look for an original');
	});
	it("Cloudflare's Images, which no limit here counts, are used only for a person's decision, and for an ad's picture", () => {
		assert.deepEqual(withAll(/\btinyPicture\b|picture-tiny|\.IMAGES\b/), ['lib/ads/media.ts', 'lib/media/picture-check.ts', 'lib/media/picture-tiny.ts']);
		assert.deepEqual(withAll(/\bsetPictureState\b/), ['lib/media/blur-corrections.ts', 'lib/media/picture-check.ts']);
		const check = files.find(({ name }) => name === 'lib/media/picture-check.ts')!.text;
		const part = (from: string, to: string) => check.slice(check.indexOf(from), check.indexOf(to));
		const decision = part('export async function setPictureState', 'async function blurWhole');
		const again = part('export async function blurGreyPictures', 'export async function finishRemovals');
		assert.equal(check.split('blurWhole(').length, 4, 'its definition, and two calls');
		assert.ok(again.includes('await blurWhole(') && again.includes("model = 'person'") && again.includes('attempts < ${GREY_TRIES}'), 'and a few more tries of the same one');
		assert.ok(decision.includes('await blurWhole('), 'in what carries out a decision');
		assert.equal(check.split('tinyPicture(').length, 2);
	});
	it('only picture-state.ts changes what a picture shows, and its copies', () => {
		const writes = (word: RegExp) => files.filter(({ text }) => word.test(text)).map(({ name }) => name).sort();
		assert.deepEqual(writes(/(?:INSERT INTO|UPDATE) picture_copies/), ['lib/media/picture-state.ts']);
		assert.deepEqual(writes(/shown_rev = \?/), ['lib/media/picture-state.ts']);
	});
	it("only video-blur-answer.ts writes a video's answer", () => {
		assert.deepEqual(withAll(/\bwomenBlur\b/), NAME_THE_ANSWER);
	});
});
