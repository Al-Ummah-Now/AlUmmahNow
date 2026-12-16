/**
 * First names are optional (owner, 2026-12-16: "why user profile says first name
 * required?"). A first sign-in with every name left blank sends exactly this body
 * from the web's /profile/create; the API must create the profile, not refuse it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ProfileCreate } from '../src/endpoints/profile/profileCreate';
import { MemoryBucket, MemoryQueue, buildApp } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ME = 'usr_new';

function setup() {
	const profiles = new MemoryBucket({});
	const env = { SEARCH_DB: new SqliteD1() as unknown as D1Database, profiles, queue: new MemoryQueue() };
	const app = buildApp((r: any) => { r.post('/api/profiles', ProfileCreate); }, { userId: ME, email: 'new.reviewer@example.com' });
	const send = (body: unknown) =>
		app.request('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env);
	return { send, profiles };
}

describe('a first profile needs no name', () => {
	it('creates a profile from a form with every name left blank', async () => {
		const { send, profiles } = setup();
		const empty = { en: '', ar: '' };
		const res = await send({
			firstName: '', firstNameLocalized: empty,
			lastName: '', lastNameLocalized: empty,
			displayName: '', displayNameLocalized: empty,
			bio: '', bioLocalized: empty,
			timezone: 'America/New_York', email: 'new.reviewer@example.com',
		});
		assert.equal(res.status, 200, await res.clone().text());
		const stored = (await (await profiles.get(ME))!.json()) as Record<string, unknown>;
		assert.equal(stored.id, ME);
		assert.ok(!stored.firstName, 'no first name is invented');
	});

	it('creates a profile from an empty body (native apps send only what they have)', async () => {
		const { send } = setup();
		assert.equal((await send({})).status, 200);
	});
});
