/**
 * POST /api/blur-requests and /states, asked of the real Worker as an app asks: who may, that an address an answer gave
 * finds its picture, and that no answer says more than the person sees (docs/features/blur-women.md §Corrections).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { REQUESTS_A_DAY } from '../src/lib/media/blur-corrections';
import { blurWorld, HOST, ID, NO_WOMEN, useWorker, WOMEN, type WorldOptions } from './blur-women-world';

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
	it('whoever is signed in and may watch it, with the time', async () => {
		const { send, kept } = await world();
		assert.equal((await send(video('blur'))).status, 401);
		const first = await send(video('blur', { atSeconds: 185.25 }), 'someone');
		assert.deepEqual([first.status, first.body], [200, { success: true }], first.text);
		assert.deepEqual((await send(video('blur', { atSeconds: 9 }), 'someone')).body, { success: true }, 'a second time is answered the same');
		assert.equal((await send(video('show'), 'other')).status, 200);
		assert.deepEqual(kept(), [
			{ kind: 'video', subject: ID, who: 'someone', want: 'blur', atMs: 185250 },
			{ kind: 'video', subject: ID, who: 'other', want: 'show', atMs: null },
		]);
	});
	it('the same answer whether it was checked or not', async () => {
		const answers = [];
		for (const blur of [null, NO_WOMEN, { ...WOMEN, blurred: undefined }]) {
			const { send, kept } = await world(blur);
			const blurAnswer = await send(video('blur'), 'someone');
			const showAnswer = await send(video('show'), 'someone');
			answers.push([blurAnswer.status, blurAnswer.text, showAnswer.status, showAnswer.body.error, showAnswer.body.reason]);
			assert.equal(kept().length, 1);
		}
		assert.deepEqual(answers[0]!.filter((part) => typeof part === 'number'), [200, 409]);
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
		const add = env.SEARCH_DB.db.prepare("INSERT INTO blur_requests (id, case_id, source, user_id, want, owner, round, created_at) VALUES (?, 'c', ?, 'someone', 'blur', 0, 0, ?)");
		for (let i = 0; i < REQUESTS_A_DAY; i++) add.run(`r${i}`, `s${i}`, Date.now());
		assert.equal((await send(video('blur'), 'someone')).status, 429);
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
	it('anybody says that a woman is not blurred, whether it was checked or not', async () => {
		for (const state of ['none', 'failed', 'waiting']) {
			const { send, kept } = await world(WOMEN, { picture: state });
			const answer = await send(picture('blur', STORED), 'someone');
			assert.deepEqual([answer.status, answer.body], [200, { success: true }], state);
			assert.equal(kept().length, 1);
		}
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

it('nothing while the switch is off', async () => {
	const { send, kept } = await world(WOMEN, { on: false });
	for (const [body, path] of [[video('blur'), ''], [{}, ''], [{ pictures: [COPY] }, '/states']] as const) {
		const answer = await send(body, 'owner', path);
		assert.deepEqual([answer.status, answer.body.error], [404, 'feature_off']);
	}
	assert.deepEqual(kept(), []);
});
