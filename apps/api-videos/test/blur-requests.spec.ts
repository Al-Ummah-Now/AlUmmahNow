/**
 * POST /api/blur-requests and /states, asked of the real Worker as an app asks: who may, that an address an answer gave
 * finds its picture, and that no answer says more than the person sees (docs/features/blur-women.md §Corrections).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { API_ERROR_CATALOGUE } from '@al-ummah/shared-types';
import { decideCorrection, REQUESTS_A_DAY, TELL_MS, tellOwners } from '../src/lib/media/blur-corrections';
import { BLURRED, blurWorld, BUNNY_HOST, CLEAR, HOST, ID, media, NO_WOMEN, useWorker, WOMEN, type WorldOptions } from './blur-women-world';

useWorker();

const PATH = '/mine.jpg';
const STORED = `https://images.alummahnow.net${PATH}`;
const CLEAR_REV = 'dddddddd11111111';
const COPY_REV = 'eeeeeeee11111111';
const COPY = `https://${HOST}/pub/pictures/${COPY_REV}/picture.jpg`;

async function world(womenBlur: unknown = WOMEN, options: WorldOptions & { picture?: string } = {}) {
	const w = await blurWorld(womenBlur, options);
	const db = w.env.SEARCH_DB.db;
	const women = (options.picture ?? 'women') === 'women';
	db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, shown_rev, shown_ext, created_at, updated_at) VALUES (?, ?, ?, ?, 'jpg', ?, ?, 1, 1)").run(PATH, options.picture ?? 'women', women ? 'private' : 'public', CLEAR_REV, women ? COPY_REV : null, women ? 'jpg' : null);
	db.prepare("INSERT INTO image_owners (path, kind, owner_id, channel_id, created_at) VALUES (?, 'post_image', 'owner', NULL, '2026-12-01T00:00:00.000+00:00')").run(PATH);
	const send = (body: unknown, as?: string, path = '') => w.call('POST', `/api/blur-requests${path}`, { as, body });
	const kept = () => (db.prepare('SELECT c.kind, c.subject, r.user_id AS who, r.want, r.at_ms AS atMs FROM blur_requests r JOIN blur_cases c ON c.id = r.case_id ORDER BY r.rowid').all() as object[]).map((row) => ({ ...row }));
	return { ...w, send, kept };
}
const video = (want: string, more = {}) => ({ kind: 'video', id: ID, want, ...more });
const picture = (want: string, url = COPY) => ({ kind: 'picture', url, want });

describe('a video', () => {
	it('its owner says so, with the time; nobody else can', async () => {
		const { send, kept } = await world();
		assert.equal((await send(video('blur'))).status, 401);
		for (const want of ['blur', 'show']) {
			const other = await send(video(want), 'someone');
			assert.deepEqual([other.status, other.body.code], [403, 'forbidden'], want);
		}
		const first = await send(video('blur', { atSeconds: 185.25 }), 'owner');
		assert.deepEqual([first.status, first.body], [200, { success: true }], first.text);
		assert.deepEqual((await send(video('blur', { atSeconds: 189 }), 'owner')).body, { success: true }, 'the same place again is answered the same');
		assert.equal((await send(video('show'), 'owner')).status, 200);
		assert.deepEqual(kept(), [
			{ kind: 'video', subject: ID, who: 'owner', want: 'blur', atMs: 185250 },
			{ kind: 'video', subject: ID, who: 'owner', want: 'show', atMs: null },
		]);
	});
	it('each place where a woman is not blurred is kept, and nothing is answered as kept that is not', async () => {
		const { send, kept } = await world();
		const places = () => (kept() as { atMs: number | null }[]).map(({ atMs }) => atMs);
		// Sent together too; within five seconds it is the same place, and without a time one of its own
		const sent = await Promise.all([10, 60].map((atSeconds) => send(video('blur', { atSeconds }), 'owner')));
		assert.deepEqual(sent.map(({ status }) => status), [200, 200]);
		for (const more of [{ atSeconds: 15 }, { atSeconds: 5 }, { atSeconds: 15.001 }, {}, {}]) assert.equal((await send(video('blur', more), 'owner')).status, 200, JSON.stringify(more));
		assert.deepEqual(places().sort((a, b) => (a ?? -1) - (b ?? -1)), [null, 10_000, 15_001, 60_000]);
		assert.equal((await send(video('blur', { atSeconds: 120 }), 'owner')).status, 200);
		const sixth = await send(video('blur', { atSeconds: 200 }), 'owner');
		assert.deepEqual([sixth.status, sixth.body.code], [429, 'blur_requests_used_up'], 'the limit counts places');
		assert.equal((await send(video('blur', { atSeconds: 121 }), 'owner')).status, 200, 'one that is kept is answered as before');
		assert.equal(places().length, REQUESTS_A_DAY);
	});
	it('the same answer whether it was checked or not', async () => {
		const answers = [];
		for (const blur of [null, NO_WOMEN, { ...WOMEN, blurred: undefined }]) {
			const { send, kept } = await world(blur);
			const other = await send(video('blur'), 'someone');
			const blurAnswer = await send(video('blur'), 'owner');
			const showAnswer = await send(video('show'), 'owner');
			answers.push([other.status, other.text, blurAnswer.status, blurAnswer.text, showAnswer.status, showAnswer.body.code]);
			assert.equal(kept().length, 1);
		}
		assert.deepEqual(answers[0]!.filter((part) => typeof part === 'number'), [403, 200, 409]);
		assert.equal(answers[0]!.at(-1), 'nothing_to_correct');
		assert.deepEqual(answers[1], answers[0]);
		assert.deepEqual(answers[2], answers[0]);
	});
	it('one that the person may not watch is not there', async () => {
		const { send, kept } = await world(WOMEN, { more: { isPublic: false, visibility: 'private' } });
		const hidden = await send(video('blur'), 'someone');
		const missing = await send({ ...video('blur'), id: 'nothing' }, 'someone');
		assert.deepEqual([hidden.status, hidden.body], [404, missing.body]);
		assert.equal((await send(video('blur'), 'owner')).status, 200);
		assert.equal(kept().length, 1);
	});
	it('five a day', async () => {
		const { env, send } = await world();
		const add = env.SEARCH_DB.db.prepare("INSERT INTO blur_requests (id, case_id, source, user_id, want, owner, round, created_at) VALUES (?, 'c', ?, 'owner', 'blur', 1, 0, ?)");
		for (let i = 0; i < REQUESTS_A_DAY; i++) add.run(`r${i}`, `s${i}`, Date.now());
		const sixth = await send(video('blur'), 'owner');
		assert.deepEqual([sixth.status, sixth.body.code, sixth.body.action, sixth.body.message], [429, 'blur_requests_used_up', 'none', 'You can report 5 pictures or videos a day. Try again tomorrow.']);
		assert.equal(REQUESTS_A_DAY, 5, 'the text says it');
	});
	it('what is not understood is refused', async () => {
		const { send } = await world();
		for (const body of [video('hide'), video('blur', { atSeconds: -1 }), { kind: 'picture', want: 'blur' }, {}]) assert.ok([400, 422].includes((await send(body, 'someone')).status), JSON.stringify(body));
	});
});

describe('a picture', () => {
	it('its owner says that there is no woman in it, by the address of the copy or the stored one', async () => {
		for (const url of [COPY, STORED, `${COPY}?p=${CLEAR_REV}`]) {
			const { send, kept } = await world();
			const states = async (as: string) => (await send({ pictures: [url, 'https://elsewhere.test/x.jpg'] }, as, '/states')).body;
			assert.deepEqual(await states('owner'), { success: true, states: ['blurred', null] });
			assert.equal((await send(picture('show', url), 'someone')).status, 403);
			assert.equal((await send(picture('show', url), 'owner')).status, 200, url);
			assert.deepEqual(kept(), [{ kind: 'picture', subject: PATH, who: 'owner', want: 'show', atMs: null }]);
			assert.deepEqual(await states('owner'), { success: true, states: ['asked', null] });
			assert.deepEqual(await states('someone'), { success: true, states: [null, null] });
		}
	});
	it('its owner says that a woman is not blurred, whether it was checked or not', async () => {
		for (const state of ['none', 'failed', 'waiting']) {
			const { send, kept } = await world(WOMEN, { picture: state });
			const answer = await send(picture('blur', STORED), 'owner');
			assert.deepEqual([answer.status, answer.body], [200, { success: true }], state);
			assert.equal(kept().length, 1);
		}
	});
	it('the answer to anybody else does not tell whether it is blurred', async () => {
		const answers = [];
		for (const state of ['women', 'none', 'failed', 'waiting']) {
			const { send, kept } = await world(WOMEN, { picture: state });
			for (const want of ['blur', 'show']) {
				const { status, text } = await send(picture(want, STORED), 'someone');
				answers.push(`${status} ${text}`);
			}
			assert.equal(kept().length, 0);
		}
		assert.equal(new Set(answers).size, 1);
		assert.match(answers[0]!, /^403 /);
		const own = await (await world()).send(picture('blur'), 'owner');
		assert.deepEqual([own.status, own.body.code], [409, 'nothing_to_correct']);
	});
	it('a second time after a person kept it blurred: the owner is told so, in both languages', async () => {
		const { env, send } = await world();
		await send(picture('show'), 'owner');
		const { id, version } = env.SEARCH_DB.db.prepare('SELECT id, version FROM blur_cases').get() as { id: string; version: number };
		await decideCorrection(env as never, { id, version, actorId: 'mod', decision: 'keep' });
		assert.deepEqual((await send({ pictures: [COPY] }, 'owner', '/states')).body.states, ['asked'], 'until it cannot be undone');
		await tellOwners(env as never, Date.now() + TELL_MS);
		const states = await send({ pictures: [COPY] }, 'owner', '/states');
		assert.deepEqual(states.body.states, ['kept']);
		const again = await send(picture('show'), 'owner');
		assert.deepEqual([again.status, again.body.code], [409, 'picture_stays_blurred']);
		for (const text of Object.values(API_ERROR_CATALOGUE.picture_stays_blurred).concat(Object.values(API_ERROR_CATALOGUE.nothing_to_correct))) assert.doesNotMatch(String(text), /reload|أعد التحميل/i);
	});
	it("a video's cover is there for who may watch the video", async () => {
		const cover = `/thumbnails/${ID}/a.jpg`;
		for (const [more, status] of [[{}, 403], [{ isPublic: false, visibility: 'private' }, 404]] as const) {
			const { env, send, kept } = await world(WOMEN, { more });
			env.SEARCH_DB.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'none', 'public', 'ffffffff11111111', 'jpg', 1, 1)").run(cover);
			env.SEARCH_DB.db.prepare("INSERT INTO image_owners (path, kind, owner_id, channel_id, created_at) VALUES (?, 'video_thumbnail', 'owner', NULL, '2026-12-01T00:00:00.000+00:00')").run(cover);
			const url = `https://images.alummahnow.net${cover}`;
			assert.equal((await send(picture('blur', url), 'someone')).status, status);
			assert.equal(kept().length, 0);
			assert.equal((await send(picture('blur', url), 'owner')).status, 200);
		}
	});
	it("the owner of a video may ask about its cover, whoever put it there", async () => {
		const cover = `/thumbnails/${ID}/a.jpg`;
		const url = `https://images.alummahnow.net${cover}`;
		// Nobody is known to have uploaded it, or somebody else did
		for (const row of [null, 'editor']) {
			const { env, send, kept } = await world(WOMEN, { more: { userId: 'editor' } });
			env.SEARCH_DB.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, shown_rev, shown_ext, created_at, updated_at) VALUES (?, 'women', 'private', 'ffffffff11111111', 'jpg', 'ffffffff22222222', 'jpg', 1, 1)").run(cover);
			if (row) env.SEARCH_DB.db.prepare("INSERT INTO image_owners (path, kind, owner_id, channel_id, created_at) VALUES (?, 'video_thumbnail', ?, NULL, '2026-12-01T00:00:00.000+00:00')").run(cover, row);
			const stateFor = async (as: string) => (await send({ pictures: [url] }, as, '/states')).body.states[0];
			assert.deepEqual([await stateFor('owner'), await stateFor('someone')], ['blurred', null]);
			assert.equal((await send(picture('show', url), 'someone')).status, 403);
			assert.equal((await send(picture('show', url), 'owner')).status, 200);
			assert.deepEqual(kept(), [{ kind: 'picture', subject: cover, who: 'owner', want: 'show', atMs: null }]);
			assert.equal(await stateFor('owner'), 'asked');
		}
	});
	it("an automatic cover is a frame of its video, so it is asked about as the video", async () => {
		const frames = [media(BLURRED.rev, 'thumb.jpg'), media(CLEAR, 'thumb.jpg'), `https://${HOST}/priv/-/${ID}/${CLEAR}/thumb.jpg`, `https://${BUNNY_HOST}/${ID}/thumbnail.jpg?token=t&expires=1`];
		for (const url of frames) {
			const { send, kept } = await world();
			const stateFor = async (as: string) => (await send({ pictures: [url] }, as, '/states')).body.states[0];
			assert.deepEqual([await stateFor('owner'), await stateFor('someone')], ['blurred', null], url);
			assert.equal((await send(picture('show', url), 'someone')).status, 403);
			assert.equal((await send(picture('show', url), 'owner')).status, 200);
			assert.equal((await send(picture('blur', url), 'owner')).status, 200);
			assert.deepEqual(kept(), ['show', 'blur'].map((want) => ({ kind: 'video', subject: ID, who: 'owner', want, atMs: null })));
			assert.equal(await stateFor('owner'), 'asked');
		}
		const { send } = await world(NO_WOMEN);
		assert.deepEqual((await send({ pictures: [frames[1]] }, 'owner', '/states')).body.states, [null], 'nothing is blurred');
		assert.equal((await send(picture('show', frames[1]), 'owner')).body.code, 'nothing_to_correct');
		const hidden = await world(WOMEN, { more: { isPublic: false, visibility: 'private' } });
		assert.equal((await hidden.send(picture('show', frames[0]), 'someone')).status, 404, 'of a video they may not watch');
		for (const url of [media(CLEAR), media(CLEAR, 'video.mp4'), `https://${HOST}/pub/pictures/1234567890abcdef/picture.jpg`, `https://evil.example/${ID}/thumbnail.jpg`]) assert.equal((await send(picture('blur', url), 'owner')).status, 404, url);
	});
	it("a live stream's cover is there for who may see the stream", async () => {
		const cover = '/thumbnails/stream1/a.jpg';
		const answers = [];
		for (const more of [{}, { isPrivate: true }, { isHidden: true }, null]) {
			const { env, send, kept } = await world();
			if (more) await env.videos.put('livestream:stream1', JSON.stringify({ id: 'stream1', userId: 'owner', title: 't', status: 'live', ...more }));
			env.SEARCH_DB.db.prepare("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES (?, 'none', 'public', 'ffffffff11111111', 'jpg', 1, 1)").run(cover);
			env.SEARCH_DB.db.prepare("INSERT INTO image_owners (path, kind, owner_id, channel_id, created_at) VALUES (?, 'video_thumbnail', 'owner', NULL, '2026-12-01T00:00:00.000+00:00')").run(cover);
			const url = `https://images.alummahnow.net${cover}`;
			answers.push([(await send(picture('blur', url), 'someone')).status, kept().length, (await send(picture('blur', url), 'owner')).status]);
			assert.equal((await send({ kind: 'video', id: 'stream1', want: 'blur' }, 'someone')).status, 404, 'the stream itself is no video');
		}
		assert.deepEqual(answers, [[403, 0, 200], [404, 0, 200], [404, 0, 200], [404, 0, 404]]);
	});
	it('ten states at a time, each picture looked up once, and no answer is kept by a cache', async () => {
		const { env, send } = await world();
		assert.ok([400, 422].includes((await send({ pictures: Array(11).fill(COPY) }, 'owner', '/states')).status));
		let looked = 0;
		const { prepare } = env.SEARCH_DB;
		env.SEARCH_DB.prepare = function (sql: string) { if (sql.includes('FROM image_owners WHERE path')) looked++; return prepare.call(this, sql); };
		const answer = await send({ pictures: [...Array(9).fill(COPY), STORED] }, 'someone', '/states');
		assert.deepEqual([answer.status, answer.body.states], [200, Array(10).fill(null)]);
		assert.equal(looked, 1);
		const mine = await send({ pictures: [...Array(9).fill(COPY), STORED] }, 'owner', '/states');
		assert.deepEqual(mine.body.states, Array(10).fill('blurred'));
		for (const one of [answer, mine, await send(picture('blur'), 'someone'), await send(picture('show'), 'someone')]) assert.match(one.headers.get('cache-control') ?? '', /no-store/, String(one.status));
	});
	it('no answer names an address, and one that is not ours is not there', async () => {
		const { send } = await world();
		for (const url of ['https://elsewhere.test/x.jpg', `https://${HOST}/pub/pictures/ffffffff00000000/picture.jpg`, 'x']) {
			const answer = await send(picture('blur', url), 'someone');
			assert.equal(answer.status, 404, url);
			assert.ok(!answer.text.includes('/pictures/') && !answer.text.includes('.jpg'), answer.text);
		}
		assert.ok(!(await send(picture('blur'), 'someone')).text.includes(PATH));
	});
});

it('each of the two has its own count in front of it, per person', async () => {
	const { env, send } = await world();
	const keys: string[] = [];
	let open = true;
	const limiter = (name: string) => ({ limit: async ({ key }: { key: string }) => (keys.push(`${name} ${key}`), { success: open }) });
	env.REPORT_LIMITER = limiter('reports');
	env.REACTION_LIMITER = limiter('reactions');
	assert.equal((await send(video('blur'), 'someone')).status, 403);
	assert.equal((await send({ pictures: [COPY] }, 'someone', '/states')).status, 200);
	assert.deepEqual(keys, ['reports blur-request:u:someone', 'reactions blur-state:u:someone']);
	open = false;
	assert.equal((await send(video('blur'), 'other')).status, 429);
	assert.equal((await send({ pictures: [COPY] }, 'other', '/states')).status, 429);
});

it('nothing while the switch is off', async () => {
	const { send, kept } = await world(WOMEN, { on: false });
	for (const [body, path] of [[video('blur'), ''], [{}, ''], [{ pictures: [COPY] }, '/states']] as const) {
		const answer = await send(body, 'owner', path);
		assert.deepEqual([answer.status, answer.body.error], [404, 'feature_off']);
	}
	assert.deepEqual(kept(), []);
});
