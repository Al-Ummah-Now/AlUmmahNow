/**
 * The files of uploaded pictures (docs/features/blur-women.md §Uploaded pictures): whatever the order in which checks,
 * decisions and a deletion meet, no original is lost and nothing stays that no row names; and the daily sweep of leftovers.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clearPictureKey, forgetFeatureSwitches, GREY_PICTURE_KEY, shownPictureKey, writeFeatureSwitch } from '@al-ummah/shared-types';
import { BLUR_WOMEN_KEPT_KEY, blurWomenOn, forgetBlurWomen } from '../src/lib/blur-women';
import { caseFor, decideCorrection, finishCorrections, undoDecision } from '../src/lib/media/blur-corrections';
import { erasePicture } from '../src/lib/media/picture-blur';
import { finishRemovals, nextPicture, savePictureResult, type PictureResult } from '../src/lib/media/picture-check';
import { PUBLIC_FEW, stopPictureSweep, SWEEP_MAX, sweepPictureFiles, waitingPictureFiles } from '../src/lib/media/picture-files';
import { finishCopies } from '../src/lib/media/picture-state';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = 1_800_000_000_000;
const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;
const REV = 'aaaaaaaa11111111';
const PICTURE = '/a.jpg';
const privateKey = (ext: string) => clearPictureKey({ clearRev: REV, ext });
const PRIVATE = privateKey('jpg');
const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

/** Numbers from 0 to 1, the same ones for the same seed (mulberry32) */
function numbers(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** While `on`, every call to a store waits until it is drawn. `faults`: how many of them fail instead. */
class Turns {
	on = false;
	waiting: (() => void)[] = [];
	constructor(readonly random: () => number, readonly faults: number) {}
	async take<T>(work: () => T | Promise<T>): Promise<T> {
		if (!this.on) return work();
		await new Promise<void>((go) => this.waiting.push(go));
		if (this.random() < this.faults) throw new Error('away');
		return work();
	}
	async run(jobs: (() => Promise<unknown>)[]): Promise<void> {
		this.on = true;
		let open = jobs.length;
		for (const job of jobs) void job().catch(() => undefined).finally(() => open--);
		while (open) {
			await new Promise((next) => setImmediate(next));
			if (this.waiting.length) this.waiting.splice(Math.floor(this.random() * this.waiting.length), 1)[0]!();
		}
		this.on = false;
	}
	/** The same object with its named calls taking turns */
	store<T extends object>(target: T, calls: string[]): T {
		return new Proxy(target, {
			get: (of, name) => {
				const value = Reflect.get(of, name, of);
				return typeof value !== 'function' ? value : calls.includes(name as string) ? (...args: unknown[]) => this.take(() => value.apply(of, args)) : value.bind(of);
			},
		});
	}
}

/** What one run leaves for the next: making a database takes longer than a run */
type Kept = { db: SqliteD1; global_settings: MemoryBucket };

async function setup(turns: Turns, private_: boolean, kept?: Kept, ext = 'jpg') {
	const stored = new Map<string, string>();
	globalThis.fetch = ((input: string, init?: RequestInit) => turns.take(() => {
		const { pathname, hostname } = new URL(input);
		if (hostname === 'api.bunny.net') return new Response(null);
		if (hostname === 'api.cloudflare.com') return Response.json({ success: true });
		if (init?.method === 'DELETE') return new Response(null, { status: stored.delete(pathname) ? 200 : 404 });
		const file = stored.get(pathname);
		return file === undefined ? new Response(null, { status: 404 }) : new Response(file);
	})) as typeof fetch;
	const db = kept?.db ?? new SqliteD1();
	if (kept) for (const table of ['picture_blur', 'picture_copies', 'blur_requests', 'blur_case_log', 'blur_cases']) db.db.exec(`DELETE FROM ${table}`);
	// Statements take their turn; a batch is one
	const real = new WeakMap<object, any>();
	const statement = (one: any): any => {
		const own = { bind: (...values: unknown[]) => statement(one.bind(...values)), first: () => turns.take(() => one.first()), all: () => turns.take(() => one.all()), run: () => turns.take(() => one.run()) };
		real.set(own, one);
		return own;
	};
	const calls = ['get', 'put', 'head', 'delete', 'list'];
	const env = {
		videos: turns.store(new MemoryBucket(), calls), channels: new MemoryBucket(), global_settings: kept?.global_settings ?? new MemoryBucket(), MEDIA: turns.store(new MemoryBucket(), calls), MEDIA_PRIVATE: turns.store(new MemoryBucket(), calls),
		// A person's blur makes its copy at once (picture-tiny.ts)
		IMAGES: turns.store({ info: async () => ({ width: 8, height: 5 }), input: () => ({ transform: () => ({ output: async () => ({ image: () => new Response('tiny').body }) }) }) }, ['info']),
		SEARCH_DB: { prepare: (sql: string) => statement(db.prepare(sql)), batch: (all: object[]) => turns.take(() => db.batch(all.map((one) => real.get(one)))) },
		MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net', image_storage_key: 'key', ZONE: 'zone', BUNNY_API_KEY: 'key', MEDIA_CDN_API_TOKEN: 'token', ENVIRONMENT: 'production',
	} as any;
	db.db.prepare("INSERT INTO picture_blur (path, clear, clear_rev, ext, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)").run(PICTURE, private_ ? 'private' : 'public', REV, ext);
	if (private_) await env.MEDIA_PRIVATE.put(privateKey(ext), 'clear');
	else stored.set(`/zone${PICTURE}`, 'clear');
	if (!kept?.global_settings.store.size) {
		forgetFeatureSwitches();
		forgetBlurWomen();
		await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
		forgetFeatureSwitches();
		await blurWomenOn(env);
	}
	const row = () => db.db.prepare('SELECT state, clear, shown_rev AS shown, shown_ext AS shownExt FROM picture_blur').get() as { state: string; clear: string; shown: string | null; shownExt: string | null } | undefined;
	const copies = () => db.db.prepare('SELECT rev, ext, kind, state FROM picture_copies').all().map((one) => ({ ...one })) as { rev: string; ext: string; kind: string; state: string }[];
	const names = () => new Set([row()?.shown && shownPictureKey(row()!.shown!, row()!.shownExt!), ...copies().map(({ rev, ext }) => shownPictureKey(rev, ext))]);
	const copy = (rev: string, kind: 'clear' | 'blurred', state = 'used', at = 1) => db.db.prepare("INSERT INTO picture_copies (rev, clear_rev, ext, kind, state, created_at) VALUES (?, ?, 'jpg', ?, ?, ?)").run(rev, REV, kind, state, at);
	return { env, db, stored, row, names, copies, copy };
}

describe('whatever the order', () => {
	// PICTURE_SEED and PICTURE_RUNS: after a change here, run some ten thousand others once
	const { PICTURE_SEED: first, PICTURE_RUNS: runs } = process.env;
	/** The last ones found something while this was written */
	const SEEDS = first ? Array.from({ length: Number(runs ?? 500) }, (_, i) => Number(first) + i) : [...Array.from({ length: 800 }, (_, i) => i + 1), 1402, 1565, 2154, 3689, 20259, 24205, 40030, 60652];
	for (const [name, faults] of [['nothing fails', 0], ['some calls fail', 0.06]] as const) {
		it(`no original is lost and nothing is left without a name: ${name}`, async () => {
			const kept = { db: new SqliteD1(), global_settings: new MemoryBucket() };
			for (const seed of SEEDS) {
				const random = numbers(seed);
				const turns = new Turns(random, faults);
				// The blurred copy is a JPEG whatever the picture is
				const ext = seed % 2 ? 'png' : 'jpg';
				const s = await setup(turns, random() < 0.3, kept, ext);
				const { env } = s;
				const any = <T>(...of: T[]): T => of[Math.floor(random() * of.length)]!;
				const women: PictureResult = { result: 'women', bytes: new TextEncoder().encode('blurred').buffer as ArrayBuffer, ext: 'jpg' };
				const check = (): PictureResult => any<PictureResult>(women, { result: 'none' }, { result: 'failed', reason: 'x' });
				const checks = () => Array.from({ length: 2 }, () => { const found = check(); return () => savePictureResult(env, REV, found, NOW); });
				// Half the runs begin with a picture that was checked, and decide about it
				const decides = random() < 0.5;
				if (decides) await savePictureResult(env, REV, random() < 0.7 ? women : check(), NOW);
				const jobs: (() => Promise<unknown>)[] = decides ? [] : checks();
				if (decides) {
					const id = await caseFor(env, 'picture', PICTURE, NOW);
					const version = () => (s.db.db.prepare('SELECT version FROM blur_cases').get() as { version: number } | undefined)?.version ?? 0;
					const decide = (n: number) => decideCorrection(env, { id, actorId: `mod${n}`, decision: any('show', s.row()?.state === 'women' ? 'show' : 'blur', 'blur'), version: version() }, NOW + n);
					if (random() < 0.5) await decide(0);
					// Later than any claim, so they overlap with one that is still at work
					const others = [() => undoDecision(env, { id, actorId: 'mod', version: version() }, NOW + 2), () => finishCorrections(env, NOW + HOUR), () => finishCorrections(env, NOW + 2 * HOUR)];
					jobs.push(() => decide(1), ...others.filter(() => random() < 0.5));
				}
				jobs.push(() => finishRemovals(env, NOW + HOUR), () => finishCopies(env, NOW + HOUR));
				const erases = random() < 0.5;
				if (erases) jobs.push(() => erasePicture(env, PICTURE));
				await turns.run(jobs);

				const which = `seed ${seed}`;
				const files = () => [...env.MEDIA.store.keys()] as string[];
				if (erases) await erasePicture(env, PICTURE);
				else for (let i = 1; i < 4; i++) await finishCorrections(env, NOW + i * 10 * HOUR);
				await finishCopies(env, NOW + 40 * HOUR);
				// Without a fault the sweep has nothing to do
				if (!faults) assert.deepEqual(files().filter((key) => !s.names().has(key)), [], `${which}: left without a name`);
				await sweepPictureFiles(env, { now: Date.now() + 2 * DAY });
				assert.deepEqual([...env.MEDIA.store.keys()].filter((key) => !s.names().has(key)), [], `${which}: public files left after the sweep`);
				await sweepPictureFiles(env, { now: Date.now() + 9 * DAY });
				assert.deepEqual(files().filter((key) => !s.names().has(key)), [], `${which}: left after the sweep`);
				const row = s.row();
				if (erases) {
					assert.deepEqual([row, files(), env.MEDIA_PRIVATE.store.size], [undefined, [], 0], which);
					continue;
				}
				assert.ok(row, which);
				assert.ok(row.clear === 'private' ? env.MEDIA_PRIVATE.store.has(privateKey(ext)) : s.stored.has(`/zone${PICTURE}`), `${which}: the original is where the row says`);
				// One row for each public copy, and it says what the picture shows
				const copies = s.copies();
				const shown = copies.find(({ rev }) => rev === row.shown);
				assert.deepEqual(copies.filter(({ state }) => state !== 'used'), [], `${which}: every copy that had to go went`);
				assert.deepEqual(files().sort(), copies.map((copy) => shownPictureKey(copy.rev, copy.ext)).sort(), `${which}: every copy is there`);
				if (row.shown) assert.equal(shown?.kind, row.state === 'women' ? 'blurred' : 'clear', `${which}: what is shown`);
				if (row.clear === 'private' && ['none', 'failed'].includes(row.state)) assert.ok(row.shown, `${which}: it is shown by its copy`);
			}
		});
	}
});

describe('the original', () => {
	it('is the file at its own address while the row says so, not one that a stopped try kept', async () => {
		const women = { result: 'women' as const, bytes: new TextEncoder().encode('blurred').buffer as ArrayBuffer, ext: 'jpg' };
		const s = await setup(new Turns(Math.random, 0), false);
		await s.env.MEDIA_PRIVATE.put(PRIVATE, 'of before');
		assert.equal(new TextDecoder().decode((await nextPicture(s.env, NOW))?.bytes), 'clear');
		await savePictureResult(s.env, REV, women, NOW);
		assert.deepEqual([s.row()?.clear, s.stored.size, new TextDecoder().decode(s.env.MEDIA_PRIVATE.store.get(PRIVATE) as never)], ['private', 0, 'clear']);
	});
	it('a copy that may be the last one keeps its name', async () => {
		const s = await setup(new Turns(Math.random, 0), true);
		s.db.db.prepare("UPDATE picture_blur SET shown_rev = ?, shown_ext = 'jpg'").run('1111111111111111');
		s.copy('1111111111111111', 'clear');
		await s.env.MEDIA.put(shownPictureKey('1111111111111111', 'jpg'), 'clear');
		s.env.MEDIA_PRIVATE.store.clear();
		await savePictureResult(s.env, REV, { result: 'failed', reason: 'x' }, NOW);
		assert.deepEqual([s.row()?.state, s.row()?.shown, s.env.MEDIA.store.size], ['failed', '1111111111111111', 1]);
	});
});

describe('a copy', () => {
	it('that was replaced goes whatever type the original has, and the admin is not told', async () => {
		for (const ext of ['png', 'webp', 'gif']) {
			const s = await setup(new Turns(Math.random, 0), true, undefined, ext);
			s.db.db.prepare("UPDATE picture_blur SET state = 'women', shown_rev = ?, shown_ext = 'jpg'").run(COPY);
			s.copy(COPY, 'blurred', 'going');
			await s.env.MEDIA.put(KEY, 'blurred');
			assert.deepEqual(await finishCopies(s.env, NOW), { removed: 1, left: 0 }, ext);
			assert.deepEqual([s.copies(), s.env.MEDIA.store.size], [[], 0]);
		}
	});
	it('that the code before this table made, and so has no row, leaves every cache when it is replaced, or is kept for the way back', async () => {
		const women = { result: 'women' as const, bytes: new TextEncoder().encode('blurred').buffer as ArrayBuffer, ext: 'jpg' };
		const old = async (state: string) => {
			const s = await setup(new Turns(Math.random, 0), true);
			s.db.db.prepare('UPDATE picture_blur SET state = ?, shown_rev = ?, shown_ext = ?').run(state, COPY, 'jpg');
			await s.env.MEDIA.put(KEY, 'of before');
			return s;
		};
		const clear = await old('waiting');
		const purged: string[] = [];
		const { fetch } = globalThis;
		globalThis.fetch = ((input: string, init?: RequestInit) => {
			if (new URL(input).hostname === 'api.cloudflare.com') purged.push(init?.body as string);
			return fetch(input, init);
		}) as typeof globalThis.fetch;
		assert.equal(await savePictureResult(clear.env, REV, women, NOW), true);
		assert.deepEqual([clear.env.MEDIA.store.has(KEY), clear.copies().length], [false, 1]);
		assert.ok(purged.some((body) => body.includes(COPY)));
		const blurred = await old('women');
		const id = await caseFor(blurred.env, 'picture', PICTURE, NOW);
		const { version } = await decideCorrection(blurred.env, { id, actorId: 'mod', decision: 'show', version: 1 }, NOW);
		await undoDecision(blurred.env, { id, actorId: 'mod', version }, NOW + 1);
		assert.deepEqual([blurred.row()?.shown, [...blurred.env.MEDIA.store.keys()]], [COPY, [KEY]]);
	});
	it('whose file the code of before deleted after a rollback is not named again', async () => {
		for (const kind of ['clear', 'blurred'] as const) {
			const s = await setup(new Turns(Math.random, 0), true, undefined, 'png');
			s.db.db.prepare(`UPDATE picture_blur SET state = '${kind === 'clear' ? 'women' : 'none'}'`).run();
			s.copy(COPY, kind);
			const id = await caseFor(s.env, 'picture', PICTURE, NOW);
			await decideCorrection(s.env, { id, actorId: 'mod', decision: kind === 'clear' ? 'show' : 'blur', version: (s.db.db.prepare('SELECT version FROM blur_cases').get() as { version: number }).version }, NOW);
			const { shown, shownExt } = s.row()!;
			assert.notEqual(shown, COPY, kind);
			assert.deepEqual([...s.env.MEDIA.store.keys()], [shownPictureKey(shown!, shownExt!)], kind);
			assert.deepEqual(s.copies().map(({ rev, state }) => [rev, state]), [[shown, 'used']], kind);
		}
	});
	const COPY = '1111111111111111';
	const KEY = shownPictureKey(COPY, 'jpg');
	/** Runs `meanwhile` once, after the first call of this kind */
	const after = (bucket: any, call: 'put' | 'delete', meanwhile: (key: string) => unknown) => {
		const real = bucket.store;
		const first = call === 'put' ? real.set.bind(real) : real.delete.bind(real);
		real[call === 'put' ? 'set' : 'delete'] = (...args: unknown[]) => {
			delete real[call === 'put' ? 'set' : 'delete'];
			const done = first(...args);
			meanwhile(args[0] as string);
			return done;
		};
	};
	it('of a check that lost goes, and another one is not taken for it', async () => {
		const s = await setup(new Turns(Math.random, 0), true);
		after(s.env.MEDIA, 'put', () => s.db.db.prepare("UPDATE picture_blur SET state = 'women'").run());
		assert.equal(await savePictureResult(s.env, REV, { result: 'none' }, NOW), false);
		assert.deepEqual([s.row()?.shown, s.copies(), s.env.MEDIA.store.size], [null, [], 0]);
	});
	it('of a deleted picture goes too when another one that lost took the private file away', async () => {
		const s = await setup(new Turns(Math.random, 0), false);
		after(s.env.MEDIA, 'put', () => s.db.db.prepare('DELETE FROM picture_blur').run());
		after(s.env.MEDIA_PRIVATE, 'put', (key) => s.env.MEDIA_PRIVATE.store.delete(key));
		await assert.rejects(savePictureResult(s.env, REV, { result: 'women', bytes: new TextEncoder().encode('blurred').buffer as ArrayBuffer, ext: 'jpg' }, NOW), /stored whole/);
		assert.deepEqual([...s.env.MEDIA.store.keys()], []);
	});
	it('that lands while its picture is deleted goes too, and out of the cache, shown or kept', async () => {
		const ofCase = await setup(new Turns(Math.random, 0), true);
		ofCase.copy(COPY, 'blurred');
		const ofRow = await setup(new Turns(Math.random, 0), true);
		ofRow.db.db.prepare("UPDATE picture_blur SET shown_rev = ?, shown_ext = 'jpg'").run(COPY);
		ofRow.copy(COPY, 'clear');
		for (const s of [ofCase, ofRow]) {
			await s.env.MEDIA.put(KEY, 'clear');
			after(s.env.MEDIA, 'delete', (key) => {
				s.env.MEDIA.store.set(key, 'clear');
				if (s === ofRow) s.db.db.prepare("UPDATE picture_blur SET state = 'none'").run();
			});
			let purges = 0;
			const { fetch } = globalThis;
			globalThis.fetch = (async (input: string, init?: RequestInit) => {
				if (new URL(input).hostname === 'api.cloudflare.com' && (init?.body as string).includes(COPY)) purges++;
				return fetch(input, init);
			}) as typeof globalThis.fetch;
			await erasePicture(s.env, PICTURE);
			globalThis.fetch = fetch;
			assert.deepEqual([...s.env.MEDIA.store.keys()], []);
			assert.equal(purges, s === ofRow ? 4 : 2);
		}
	});
});

describe('the migration', () => {
	it('carries over every copy by what it is, and leaves the old columns as they were', async () => {
		const { db } = new SqliteD1();
		const revs = { blurred: '1111111111111111', clear: '2222222222222222', either: '3333333333333333', kept: '4444444444444444', drop: '5555555555555555' };
		const add = db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, shown_rev, shown_ext, created_at, updated_at) VALUES (?1, ?2, 'private', ?3, 'png', ?4, 'jpg', 1, 1)");
		for (const [i, [state, rev]] of ([['women', revs.blurred], ['failed', revs.clear], ['waiting', revs.either], ['none', null]] as const).entries()) add.run(`/${i}.png`, state, `aaaaaaaa0000000${i}`, rev);
		db.prepare("INSERT INTO blur_cases (id, kind, subject, source, of_rev, kept_rev, kept_ext, drop_rev, drop_ext, created_at, updated_at) VALUES ('c', 'picture', '/3.png', 'x', 'aaaaaaaa00000003', ?, 'jpg', ?, 'png', 1, 1)").run(revs.kept, revs.drop);
		// The new columns are there already
		const sql = readFileSync('migrations/search/0200_picture_copies.sql', 'utf8').replace(/^ALTER TABLE .*$/gm, '');
		db.exec(sql);
		const read = () => db.prepare('SELECT rev, clear_rev, ext, kind, state FROM picture_copies ORDER BY rev').all().map((one) => Object.values(one));
		const all = [
			[revs.blurred, 'aaaaaaaa00000000', 'jpg', 'blurred', 'used'], [revs.clear, 'aaaaaaaa00000001', 'jpg', 'clear', 'used'], [revs.either, 'aaaaaaaa00000002', 'jpg', 'clear', 'going'],
			[revs.kept, 'aaaaaaaa00000003', 'jpg', 'blurred', 'used'], [revs.drop, 'aaaaaaaa00000003', 'png', 'clear', 'going'],
		];
		assert.deepEqual(read(), all);
		assert.deepEqual(db.prepare("SELECT path FROM picture_blur WHERE state = 'waiting' AND shown_rev IS NULL").all().length, 1, 'it is not known which one that is');
		assert.deepEqual(Object.values(db.prepare('SELECT kept_rev, drop_rev FROM blur_cases').get()!), [revs.kept, revs.drop], 'for a rollback');
		db.exec(sql);
		assert.deepEqual(read(), all, 'done twice, nothing changes');
	});
});

describe('the daily sweep', () => {
	const old = { now: Date.now() + 2 * DAY };
	const LOST = 'dddddddd11111111';
	const swept = async (...args: Parameters<typeof sweepPictureFiles>) => (await sweepPictureFiles(...args)).deleted;
	async function withLost() {
		const s = await setup(new Turns(Math.random, 0), true);
		s.env.MEDIA_PRIVATE.store.set(clearPictureKey({ clearRev: LOST, ext: 'png' }), 'clear');
		s.env.MEDIA.store.set(shownPictureKey(LOST, 'jpg'), 'blurred');
		for (const bucket of [s.env.MEDIA, s.env.MEDIA_PRIVATE]) for (const key of bucket.store.keys()) bucket.uploaded.set(key, new Date());
		const add = (bucket: 'MEDIA' | 'MEDIA_PRIVATE', key: string) => { s.env[bucket].store.set(key, 'x'); s.env[bucket].uploaded.set(key, new Date()); };
		return { ...s, add, keys: () => [...s.env.MEDIA.store.keys(), ...s.env.MEDIA_PRIVATE.store.keys()].sort() };
	}

	it('takes what has no name for a day, and nothing else', async () => {
		const s = await withLost();
		const names = { shown: '1111111111111111', kept: '2222222222222222', drop: '3333333333333333' };
		s.db.db.prepare('UPDATE picture_blur SET shown_rev = ?').run(names.shown);
		s.copy(names.kept, 'blurred');
		s.copy(names.drop, 'clear', 'going');
		for (const rev of Object.values(names)) s.add('MEDIA', shownPictureKey(rev, 'jpg'));
		for (const key of [GREY_PICTURE_KEY, `pub/v1/${LOST}/picture.jpg`, `pub/pictures/${LOST}/other.jpg`, `pub/thumbs/v1/${LOST}.jpg`]) s.add('MEDIA', key);
		const all = s.keys();
		assert.equal(await swept(s.env), 0, 'too young');
		assert.deepEqual(s.keys(), all);
		assert.equal(await swept(s.env, old), 1);
		assert.deepEqual(s.keys(), all.filter((key) => key !== shownPictureKey(LOST, 'jpg')), 'the private original waits');
	});

	it('takes a private original only after a week in which nothing named it, however old it is', async () => {
		const s = await withLost();
		const lost = clearPictureKey({ clearRev: LOST, ext: 'png' });
		const day = (n: number) => ({ now: old.now + n * DAY });
		assert.deepEqual(await sweepPictureFiles(s.env, day(30)), { deleted: 1, waiting: 1, since: day(30).now, stopped: false });
		assert.deepEqual(await sweepPictureFiles(s.env, day(36.9)), { deleted: 0, waiting: 1, since: day(30).now, stopped: false });
		assert.deepEqual(await waitingPictureFiles(s.env), { deleted: 0, waiting: 1, since: day(30).now, stopped: false });
		// The restored row names it again; when it is lost once more, its week begins anew
		s.db.db.prepare("INSERT INTO picture_blur (path, clear, clear_rev, ext, created_at, updated_at) VALUES ('/b.png', 'private', ?, 'png', 1, 1)").run(LOST);
		assert.equal((await sweepPictureFiles(s.env, day(38))).waiting, 0);
		s.db.db.prepare("DELETE FROM picture_blur WHERE path = '/b.png'").run();
		assert.equal(await swept(s.env, day(39)), 0);
		assert.ok(s.env.MEDIA_PRIVATE.store.has(lost));
		assert.deepEqual(await sweepPictureFiles(s.env, day(46)), { deleted: 1, waiting: 0, since: null, stopped: false });
		assert.equal(s.env.MEDIA_PRIVATE.store.has(lost), false);
	});

	it('a stop and a start during a run: it writes no old date back, and deletes nothing by them', async () => {
		const DATES = 'ops/picture-files-waiting.json';
		// While the files are listed, and right before the first deletion
		for (const when of ['list', 'head'] as const) {
			const s = await withLost();
			await sweepPictureFiles(s.env, { now: old.now });
			// Another one is found by the run, so it has something to write
			s.add('MEDIA_PRIVATE', clearPictureKey({ clearRev: 'eeeeeeee11111111', ext: 'png' }));
			const [lost, settings] = [clearPictureKey({ clearRev: LOST, ext: 'png' }), s.env.global_settings];
			const bucket = when === 'list' ? s.env.MEDIA_PRIVATE : s.env.SEARCH_DB;
			const call = when === 'list' ? 'list' : 'prepare';
			const real = bucket[call];
			let n = 0;
			// The rows are read again before the first deletion: for the second time
			const restart = () => void (++n === (when === 'list' ? 1 : 2) && (settings.store.delete(DATES), settings.store.delete('ops/picture-sweep-stopped.json')));
			bucket[call] = (...args: unknown[]) => { restart(); return real.apply(bucket, args); };
			const later = old.now + 8 * DAY;
			const run = await sweepPictureFiles(s.env, { now: later });
			bucket[call] = real;
			assert.ok(n >= (when === 'list' ? 1 : 2), when);
			assert.deepEqual([run.deleted, run.waiting, s.env.MEDIA_PRIVATE.store.has(lost), settings.store.has(DATES)], [0, 0, true, false], when);
			assert.equal((await sweepPictureFiles(s.env, { now: later + DAY })).since, later + DAY, `${when}: its week begins again`);
		}
	});

	it('does nothing while it is stopped, and says so', async () => {
		const s = await withLost();
		const all = s.keys();
		await stopPictureSweep(s.env, true);
		assert.deepEqual(await sweepPictureFiles(s.env, { now: old.now + 30 * DAY }), { deleted: 0, waiting: 0, since: null, stopped: true });
		assert.deepEqual(s.keys(), all);
		await stopPictureSweep(s.env, false);
		assert.equal(await swept(s.env, old), 1);
	});

	it('stops between two deletions, and looks for the rows again right before the first', async () => {
		for (const [meanwhile, left] of [['stop', 1], ['restore', 2], ['restore one', 1]] as const) {
			const s = await withLost();
			const keys = [LOST, 'eeeeeeee11111111'].map((rev) => clearPictureKey({ clearRev: rev, ext: 'png' }));
			s.add('MEDIA_PRIVATE', keys[1]!);
			s.env.MEDIA.store.clear();
			await sweepPictureFiles(s.env, old);
			const restore = (rev: string) => s.db.db.prepare("INSERT INTO picture_blur (path, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'private', ?, 'png', 1, 1)").run(`/${rev}.png`, rev);
			const list = s.env.MEDIA.list.bind(s.env.MEDIA);
			// The last thing read before the deletions
			if (meanwhile !== 'stop') s.env.MEDIA.list = async (...args: unknown[]) => { s.env.MEDIA.list = list; restore(LOST); if (meanwhile === 'restore') restore('eeeeeeee11111111'); return list(...args); };
			const remove = s.env.MEDIA_PRIVATE.delete.bind(s.env.MEDIA_PRIVATE);
			if (meanwhile === 'stop') s.env.MEDIA_PRIVATE.delete = async (key: string) => { await remove(key); await stopPictureSweep(s.env, true); };
			const { deleted, stopped, waiting } = await sweepPictureFiles(s.env, { now: old.now + 8 * DAY });
			assert.deepEqual([keys.filter((key) => s.env.MEDIA_PRIVATE.store.has(key)).length, deleted, stopped, waiting], [left, 2 - left, meanwhile === 'stop', meanwhile === 'stop' ? 1 : 0], meanwhile);
		}
	});

	it('started again after a long repair, every original has a new week', async () => {
		const s = await withLost();
		const lost = clearPictureKey({ clearRev: LOST, ext: 'png' });
		await sweepPictureFiles(s.env, old);
		await stopPictureSweep(s.env, true);
		await stopPictureSweep(s.env, false);
		const later = old.now + 30 * DAY;
		assert.deepEqual(await sweepPictureFiles(s.env, { now: later }), { deleted: 0, waiting: 1, since: later, stopped: false });
		assert.ok(s.env.MEDIA_PRIVATE.store.has(lost));
		assert.equal(await swept(s.env, { now: later + 7 * DAY }), 1);
	});

	it('looks for a hundred of the originals that were not listed, each day others, and keeps its list whatever becomes of that', async () => {
		const s = await withLost();
		const many = Array.from({ length: 250 }, (_, i) => `a${i.toString(16).padStart(15, '0')}`);
		for (const rev of many) s.add('MEDIA_PRIVATE', clearPictureKey({ clearRev: rev, ext: 'jpg' }));
		await sweepPictureFiles(s.env, old);
		for (const rev of many) s.env.MEDIA_PRIVATE.store.delete(clearPictureKey({ clearRev: rev, ext: 'jpg' }));
		const head = s.env.MEDIA_PRIVATE.head.bind(s.env.MEDIA_PRIVATE);
		let heads = 0;
		s.env.MEDIA_PRIVATE.head = async (key: string) => { heads++; return head(key); };
		const waits: number[] = [];
		for (const [i, from] of [many[200]!, '0000000000000000', 'ffffffffffffffff'].entries()) waits.push((await sweepPictureFiles(s.env, { now: old.now + (i + 1) * DAY, from })).waiting);
		assert.deepEqual([waits, heads], [[151, 51, 1], 250]);
		s.add('MEDIA_PRIVATE', clearPictureKey({ clearRev: many[0]!, ext: 'jpg' }));
		await sweepPictureFiles(s.env, { now: old.now + 4 * DAY });
		s.env.MEDIA_PRIVATE.store.delete(clearPictureKey({ clearRev: many[0]!, ext: 'jpg' }));
		s.add('MEDIA_PRIVATE', clearPictureKey({ clearRev: many[1]!, ext: 'jpg' }));
		s.env.MEDIA_PRIVATE.head = async () => { throw new Error('away'); };
		await assert.rejects(sweepPictureFiles(s.env, { now: old.now + 5 * DAY }), /away/);
		assert.equal((await waitingPictureFiles(s.env)).waiting, 3, 'the new one is written down');
	});

	it('takes nothing when it can not be told what waits or whether it is stopped', async () => {
		const s = await withLost();
		const all = s.keys();
		await sweepPictureFiles(s.env);
		for (const call of ['get', 'head'] as const) {
			const real = s.env.global_settings[call].bind(s.env.global_settings);
			s.env.global_settings[call] = async (key: string) => { if (key.includes('picture-')) throw new Error('away'); return real(key); };
			await assert.rejects(sweepPictureFiles(s.env, old), /away/);
			s.env.global_settings[call] = real;
		}
		assert.deepEqual(s.keys(), all);
	});

	it('says what waits also when it deletes nothing because too many are without a row', async () => {
		const s = await withLost();
		for (let i = 0; i < SWEEP_MAX + 1; i++) s.add('MEDIA', shownPictureKey(i.toString(16).padStart(16, '0'), 'jpg'));
		await assert.rejects(sweepPictureFiles(s.env, old), /none was deleted/);
		assert.equal((await waitingPictureFiles(s.env)).waiting, 1);
	});

	it('takes no public copy when more than a few of them, or of the private originals, are without a row', async () => {
		const s = await withLost();
		// One is there already
		for (let i = 1; i < PUBLIC_FEW; i++) s.add('MEDIA', shownPictureKey(i.toString(16).padStart(16, '0'), 'jpg'));
		s.add('MEDIA', shownPictureKey('f'.repeat(16), 'jpg'));
		const all = s.keys();
		await assert.rejects(sweepPictureFiles(s.env, old), /More than 10 public files .* none was deleted/);
		assert.deepEqual(s.keys(), all);
		s.env.MEDIA.store.delete(shownPictureKey('f'.repeat(16), 'jpg'));
		// One waits already
		for (let i = 1; i <= PUBLIC_FEW; i++) s.add('MEDIA_PRIVATE', clearPictureKey({ clearRev: `a${i.toString(16).padStart(15, '0')}`, ext: 'jpg' }));
		const { deleted, waiting } = await sweepPictureFiles(s.env, old);
		assert.deepEqual([deleted, waiting], [0, PUBLIC_FEW + 1]);
		assert.equal(s.keys().length, all.length - 1 + PUBLIC_FEW);
	});

	it('takes nothing while the rows can not be read, while the switch has never been on, or when too many are without one', async () => {
		const s = await withLost();
		const { SEARCH_DB, global_settings } = s.env;
		const all = s.keys();
		s.env.SEARCH_DB = { prepare: () => { throw new Error('away'); } };
		await assert.rejects(sweepPictureFiles(s.env, old), /away/);
		s.env.SEARCH_DB = undefined;
		assert.equal(await swept(s.env, old), 0);
		s.env.SEARCH_DB = SEARCH_DB;
		assert.ok(global_settings.store.has(BLUR_WOMEN_KEPT_KEY));
		s.env.global_settings = new MemoryBucket();
		assert.equal(await swept(s.env, old), 0);
		s.env.global_settings = global_settings;
		assert.deepEqual(s.keys(), all);
		for (let i = 0; i < SWEEP_MAX; i++) s.add('MEDIA', shownPictureKey(i.toString(16).padStart(16, '0'), 'jpg'));
		await assert.rejects(sweepPictureFiles(s.env, old), /none was deleted/);
		assert.equal(s.keys().length, all.length + SWEEP_MAX);
	});

	it('goes round a large folder from any place, a few pages a run', async () => {
		const many = Array.from({ length: 9 }, (_, i) => `${i + 1}`.repeat(16));
		for (const from of ['0000000000000000', '5555555555555555', 'ffffffffffffffff']) {
			const s = await withLost();
			for (const rev of many) s.add('MEDIA', shownPictureKey(rev, 'jpg'));
			assert.equal(await swept(s.env, { ...old, from, pageSize: 2, pages: 20 }), 10, from);
		}
		const s = await withLost();
		for (const rev of many) s.add('MEDIA', shownPictureKey(rev, 'jpg'));
		const lists = s.env.MEDIA.calls;
		assert.equal(await swept(s.env, { ...old, from: '5555555555555555', pageSize: 2, pages: 1 }), 2);
		assert.deepEqual([5, 6].map((n) => s.env.MEDIA.store.has(shownPictureKey(`${n}`.repeat(16), 'jpg'))), [false, false]);
		assert.equal(s.env.MEDIA.calls - lists, 3, 'one list, two deletions');
	});
});
