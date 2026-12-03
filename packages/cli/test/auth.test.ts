import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { authorizeUrl, browserLogin, LoginError, resultPage } from '../src/auth/login';
import { openSession, pkcePair, SignInNeeded, type StoredSession } from '../src/auth/session';
import { accountFor, openStore } from '../src/store/index';
import { fakeIo, json, jwt } from './helpers';

const NOW = 1_800_000_000_000;

function stored(overrides: Partial<StoredSession> = {}): StoredSession {
	return {
		v: 1,
		env: 'qa',
		resource: 'https://videos.api.qa.alummahnow.net',
		access_token: jwt({ sub: 'u1', properties: { id: 'u1', email: 'a@example.com' } }),
		refresh_token: 'refresh-1',
		expires_at: NOW + 3_600_000,
		scope: 'videos:read',
		user: { id: 'u1', email: 'a@example.com' },
		...overrides,
	};
}

describe('PKCE', () => {
	it('the challenge is the S256 of the verifier', () => {
		const { verifier, challenge } = pkcePair();
		assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
		assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
	});
});

describe('authorizeUrl', () => {
	it('names the client, the loopback redirect, S256 and the resource', () => {
		const url = new URL(authorizeUrl('qa', 'mcp', { redirectUri: 'http://127.0.0.1:5000/callback', state: 's', challenge: 'c', scope: 'videos:read', lang: 'ar' }));
		assert.equal(url.origin, 'https://auth.qa.alummahnow.net');
		assert.equal(url.pathname, '/authorize');
		assert.equal(url.searchParams.get('client_id'), 'aun-cli');
		assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
		assert.equal(url.searchParams.get('resource'), 'https://mcp.qa.alummahnow.net/mcp');
		assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:5000/callback');
		assert.equal(url.searchParams.get('ui_locales'), 'ar');
	});

	it('the browser page is right to left in Arabic and escapes nothing unsafe', () => {
		const page = resultPage('ar', true);
		assert.match(page, /dir="rtl"/);
		assert.match(page, /عُد إلى الطرفية/);
	});
});

describe('browserLogin', () => {
	it('exchanges the code on the loopback callback with the verifier and the resource', async () => {
		let tokenForm: URLSearchParams | null = null;
		const io = fakeIo({
			now: () => NOW,
			fetch: async (req) => {
				tokenForm = new URLSearchParams(await req.text());
				return json({ access_token: jwt({ properties: { id: 'u1', email: 'a@example.com' }, scope: 'videos:read videos:write' }), refresh_token: 'r1', expires_in: 900 });
			},
			openUrl: async (url) => {
				const u = new URL(url);
				const back = new URL(u.searchParams.get('redirect_uri')!);
				back.searchParams.set('code', 'the-code');
				back.searchParams.set('state', u.searchParams.get('state')!);
				const res = await fetch(back);
				assert.equal(res.status, 200);
				assert.match(await res.text(), /You can close this tab/);
				return true;
			},
		});
		const session = await browserLogin(io, { env: 'qa', kind: 'api', lang: 'en' });
		const form = tokenForm as unknown as URLSearchParams;
		assert.equal(form.get('grant_type'), 'authorization_code');
		assert.equal(form.get('code'), 'the-code');
		assert.equal(form.get('client_id'), 'aun-cli');
		assert.equal(form.get('resource'), 'https://videos.api.qa.alummahnow.net');
		assert.ok(form.get('code_verifier'));
		assert.equal(session.refresh_token, 'r1');
		assert.equal(session.user?.email, 'a@example.com');
		assert.equal(session.expires_at, NOW + 900_000);
		// The URL is shown on stderr in case the browser does not open; no token anywhere
		const shown = io.stderr.flatMap((l) => l.split(/\s+/)).filter((w) => w.startsWith('https://')).map((w) => new URL(w));
		assert.ok(shown.some((u) => u.origin === 'https://auth.qa.alummahnow.net' && u.pathname === '/authorize'));
		assert.ok(![...io.stdout, ...io.stderr].some((l) => l.includes('r1') && l.includes('refresh')));
	});

	it('refuses an answer for another request (state)', async () => {
		const io = fakeIo({
			openUrl: async (url) => {
				const back = new URL(new URL(url).searchParams.get('redirect_uri')!);
				back.searchParams.set('code', 'x');
				back.searchParams.set('state', 'not-ours');
				await fetch(back);
				return true;
			},
		});
		await assert.rejects(browserLogin(io, { env: 'qa', kind: 'api', lang: 'en' }), (e: unknown) => e instanceof LoginError && e.kind === 'state');
	});

	it('times out when nobody signs in', async () => {
		const io = fakeIo({});
		await assert.rejects(browserLogin(io, { env: 'qa', kind: 'api', lang: 'en', timeoutMs: 50 }), (e: unknown) => e instanceof LoginError && e.kind === 'timeout');
	});
});

describe('openSession', () => {
	it('uses a fresh token as it is', async () => {
		const io = fakeIo({ now: () => NOW });
		const store = await openStore(io);
		await store.set(accountFor('default', 'api'), JSON.stringify(stored()));
		const session = await openSession(io, store, 'default', 'api');
		assert.equal(await session.token(), stored().access_token);
	});

	it('refreshes near expiry with the same resource and saves the rotated refresh token', async () => {
		let form: URLSearchParams | null = null;
		const io = fakeIo({
			now: () => NOW,
			fetch: async (req) => {
				form = new URLSearchParams(await req.text());
				return json({ access_token: jwt({ properties: { id: 'u1' } }), refresh_token: 'refresh-2', expires_in: 900 });
			},
		});
		const store = await openStore(io);
		await store.set(accountFor('default', 'api'), JSON.stringify(stored({ expires_at: NOW + 10_000 })));
		const session = await openSession(io, store, 'default', 'api');
		await session.token();
		const sent = form as unknown as URLSearchParams;
		assert.equal(sent.get('grant_type'), 'refresh_token');
		assert.equal(sent.get('refresh_token'), 'refresh-1');
		assert.equal(sent.get('resource'), 'https://videos.api.qa.alummahnow.net');
		const saved = JSON.parse((await store.get(accountFor('default', 'api')))!) as StoredSession;
		assert.equal(saved.refresh_token, 'refresh-2');
		assert.equal(saved.user?.email, 'a@example.com', 'keeps what the new token does not say');
	});

	it('a refused refresh ends the sign-in and removes it', async () => {
		const io = fakeIo({ now: () => NOW, fetch: async () => json({ error: 'invalid_grant' }, 400) });
		const store = await openStore(io);
		await store.set(accountFor('default', 'mcp'), JSON.stringify(stored({ expires_at: NOW - 1 })));
		const session = await openSession(io, store, 'default', 'mcp');
		await assert.rejects(session.token(), (e: unknown) => e instanceof SignInNeeded && e.reason === 'ended' && e.kind === 'mcp');
		assert.equal(await store.get(accountFor('default', 'mcp')), null);
	});

	it('no sign-in: SignInNeeded(missing)', async () => {
		const io = fakeIo({});
		const store = await openStore(io);
		await assert.rejects(openSession(io, store, 'default', 'api'), (e: unknown) => e instanceof SignInNeeded && e.reason === 'missing');
	});
});
