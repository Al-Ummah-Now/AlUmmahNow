/** How long names, bios and descriptions may be, and who may like a video. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ABOUT_TEXT_MAX, NAME_MAX, resolveDisplayName, TEXT_LANGUAGES_MAX } from '@al-ummah/shared-types';
import { ChannelCreate } from '../src/endpoints/channel/channelCreate';
import { ChannelUpdate } from '../src/endpoints/channel/channelUpdate';
import { ProfileCreate } from '../src/endpoints/profile/profileCreate';
import { ProfileUpdate } from '../src/endpoints/profile/profileUpdate';
import { InitiateBodySchema } from '../src/endpoints/video/uploadInitiate';
import { LikeCreate } from '../src/endpoints/video/videoLikeCreate';
import { LikeDelete } from '../src/endpoints/video/videoLikeDelete';
import { VideoUpdate } from '../src/endpoints/video/videoUpdate';
import { resolveCommentAuthor } from '../src/lib/comments';
import { toPublicChannel, toPublicProfile } from '../src/lib/public-views';
import { transformChannelToView, transformProfileToView } from '../src/lib/transformations';
import { buildApp, MemoryBucket, MemoryQueue, videoFixture } from './helpers';

const LONG_NAME = 'ن'.repeat(NAME_MAX + 1);
const LONG_TEXT = 'a'.repeat(ABOUT_TEXT_MAX + 1);
const manyLanguages = Object.fromEntries(Array.from({ length: TEXT_LANGUAGES_MAX + 1 }, (_, i) => [`x${i}`, 'text']));

function setup(records: { channel?: object; profile?: object; video?: object } = {}) {
	const env = {
		ENVIRONMENT: 'test',
		channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'u1', name: 'Lessons', dateCreated: '2026-01-01T00:00:00Z', ...records.channel } }),
		profiles: new MemoryBucket({ u1: { id: 'u1', userName: 'amina', email: 'u1@test.local', dateCreated: '2026-01-01T00:00:00Z', ...records.profile } }),
		videos: new MemoryBucket({ v1: videoFixture({ id: 'v1', userId: 'u1', channelId: 'ch1', ...records.video }) }),
		global_settings: new MemoryBucket(),
		queue: new MemoryQueue(),
	};
	const as = (userId: string) => {
		const app = buildApp((router) => {
			router.post('/api/channels', ChannelCreate);
			router.put('/api/channels/:id', ChannelUpdate);
			router.post('/api/profile', ProfileCreate);
			router.put('/api/profile', ProfileUpdate);
			router.put('/api/videos/:id', VideoUpdate);
			router.post('/api/videos/:id/likes', LikeCreate);
			router.delete('/api/videos/:id/likes', LikeDelete);
		}, { userId });
		return async (method: string, path: string, body: object = {}) => {
			const res = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env as never);
			return { status: res.status, body: (await res.json()) as { code?: string } };
		};
	};
	const stored = (bucket: 'channels' | 'profiles' | 'videos', key: string) => JSON.parse(env[bucket].store.get(key)!);
	return { env, as, stored };
}

describe('the length of names, bios and descriptions', () => {
	it('something new over the cap is refused with its code', async () => {
		const call = setup().as('u2');
		for (const [path, body, code] of [
			['/api/channels', { name: LONG_NAME }, 'name_too_long'],
			['/api/channels', { name: 'A', nameLocalized: { ar: LONG_NAME } }, 'name_too_long'],
			['/api/channels', { name: 'A', description: LONG_TEXT }, 'description_too_long'],
			['/api/channels', { name: 'A', descriptionLocalized: manyLanguages }, 'too_many_languages'],
			['/api/profile', { displayName: LONG_NAME }, 'name_too_long'],
			['/api/profile', { bioLocalized: { en: LONG_TEXT } }, 'description_too_long'],
		] as const) {
			const answer = await call('POST', path, body);
			assert.deepEqual([answer.status, answer.body.code], [400, code], JSON.stringify(body).slice(0, 60));
		}
		const upload = { title: 'A', fileSize: 1, mimeType: 'video/mp4' };
		assert.equal(InitiateBodySchema.safeParse({ ...upload, description: LONG_TEXT }).success, false);
		assert.equal(InitiateBodySchema.safeParse({ ...upload, descriptionLocalized: { ar: LONG_TEXT } }).success, false);
		assert.equal(InitiateBodySchema.safeParse({ ...upload, description: LONG_TEXT.slice(1) }).success, true);
	});

	it('an edit over the cap is refused, and nothing is stored', async () => {
		const t = setup();
		const call = t.as('u1');
		for (const [path, body, code] of [
			['/api/channels/ch1', { name: LONG_NAME }, 'name_too_long'],
			['/api/channels/ch1', { descriptionLocalized: { en: LONG_TEXT } }, 'description_too_long'],
			['/api/channels/ch1', { nameLocalized: manyLanguages }, 'too_many_languages'],
			['/api/profile', { firstNameLocalized: { en: LONG_NAME } }, 'name_too_long'],
			['/api/profile', { bio: LONG_TEXT }, 'description_too_long'],
			['/api/videos/v1', { description: LONG_TEXT }, 'description_too_long'],
			['/api/videos/v1', { descriptionLocalized: { ar: LONG_TEXT } }, 'description_too_long'],
		] as const) {
			const answer = await call('PUT', path, body);
			assert.deepEqual([answer.status, answer.body.code], [400, code], path);
		}
		assert.equal(t.stored('channels', 'ch1').name, 'Lessons');
		assert.equal(t.stored('videos', 'v1').description, videoFixture().description);
	});

	it('a record that was longer before can be saved again, and made shorter', async () => {
		const text = `${LONG_TEXT} and more`;
		const t = setup({ channel: { name: LONG_NAME, description: text, descriptionLocalized: { ...manyLanguages, en: text } }, profile: { bio: text }, video: { description: text } });
		const call = t.as('u1');
		const same = { name: LONG_NAME, description: text, descriptionLocalized: { ...manyLanguages, en: text } };
		assert.equal((await call('PUT', '/api/channels/ch1', { ...same, location: 'Cairo' })).status, 200);
		assert.equal(t.stored('channels', 'ch1').location, 'Cairo');
		assert.equal((await call('PUT', '/api/profile', { bio: LONG_TEXT, displayName: 'Amina' })).status, 200);
		assert.equal((await call('PUT', '/api/videos/v1', { description: text, title: 'Another title' })).status, 200);
		assert.equal((await call('PUT', '/api/videos/v1', { description: `${text}!` })).status, 400);
	});

	it('a longer name that is stored is cut where it is shown', () => {
		const cut = LONG_NAME.slice(1);
		const names = { name: LONG_NAME, nameLocalized: { ar: LONG_NAME, en: 'Lessons' } };
		assert.deepEqual(resolveCommentAuthor({ userId: 'u', channelId: 'c' }, names, null), { userId: 'u', channelId: 'c', displayName: cut, displayNameLocalized: { ar: cut, en: 'Lessons' }, avatarUrl: undefined });
		assert.equal(resolveCommentAuthor({ userId: 'u', channelId: '' }, null, { displayName: LONG_NAME }).displayName, cut);
		assert.equal(resolveDisplayName({ firstName: LONG_NAME, lastName: 'B' }), `${cut} B`);
		for (const view of [toPublicChannel({ id: 'c', userId: 'u', ...names } as never), transformChannelToView({ id: 'c', userId: 'u', ...names } as never)]) {
			assert.deepEqual([view.name, view.nameLocalized], [cut, { ar: cut, en: 'Lessons' }]);
		}
		const person = { id: 'u', userName: LONG_NAME, displayName: LONG_NAME, displayNameLocalized: { ar: LONG_NAME } };
		for (const view of [toPublicProfile(person as never), transformProfileToView(person as never)]) {
			assert.deepEqual([view.userName, view.displayName, view.displayNameLocalized], [cut, cut, { ar: cut }]);
		}
		// Characters, not halves of them
		assert.equal(resolveDisplayName({ displayName: '🌙'.repeat(NAME_MAX + 5) }), '🌙'.repeat(NAME_MAX));
	});
});

describe('liking a video', () => {
	const likes = [{ id: 'l1', userId: 'u2', channelId: 'u2', entityId: 'v1', dateCreated: '2026-01-01T00:00:00Z' }];
	for (const [what, video] of [['private', { isPublic: false }], ['removed', { isDeleted: true }]] as const) {
		it(`a ${what} one answers as a missing one; a like from before can be taken back`, async () => {
			const t = setup({ video: { ...video, likes } });
			const answer = await t.as('u3')('POST', '/api/videos/v1/likes');
			assert.deepEqual([answer.status, answer.body], [404, { success: false, error: 'Object not found' }]);
			assert.equal(t.stored('videos', 'v1').likes.length, 1);
			assert.equal((await t.as('u2')('DELETE', '/api/videos/v1/likes')).status, 200);
			assert.equal(t.stored('videos', 'v1').likes.length, 0);
		});
	}

	it('its owner likes a private one, and anyone a public or an unlisted one', async () => {
		for (const [user, video] of [['u1', { isPublic: false }], ['u3', {}], ['u3', { isPublic: false, isUnlisted: true }]] as const) {
			const t = setup({ video });
			assert.equal((await t.as(user)('POST', '/api/videos/v1/likes')).status, 200, JSON.stringify(video));
			assert.deepEqual(t.stored('videos', 'v1').likes.map((like: { userId: string }) => like.userId), [user]);
		}
	});
});
