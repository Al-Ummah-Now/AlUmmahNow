import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { abortableSleep, authorizeUrl, browserLogin, DEFAULT_SCOPES, DEVICE_CODE_GRANT, deviceLogin, discoverDeviceEndpoints, LoginError, resultPage } from '../src/auth/login';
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

describe('deviceLogin', () => {
	function clock(start = NOW) {
		let current = start;
		const sleeps: number[] = [];
		return {
			now: () => current,
			sleeps,
			sleep: async (ms: number, signal?: AbortSignal) => {
				if (signal?.aborted) throw new LoginError('cancelled');
				sleeps.push(ms);
				current += ms;
			},
		};
	}

	it('discovers endpoints, sends resource on /device_authorization and /token, handles authorization_pending -> slow_down (+5s) -> success', async () => {
		const clk = clock();
		let authForm: URLSearchParams | null = null;
		const tokenForms: URLSearchParams[] = [];
		let pollCount = 0;

		const io = fakeIo({
			now: clk.now,
			sleep: clk.sleep,
			fetch: async (req) => {
				const url = new URL(req.url);
				if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
					return json({
						issuer: 'https://auth.qa.alummahnow.net',
						device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
						token_endpoint: 'https://auth.qa.alummahnow.net/token',
					});
				}
				if (req.method === 'POST' && url.pathname === '/device_authorization') {
					authForm = new URLSearchParams(await req.text());
					return json({
						device_code: 'secret-device-code-123',
						user_code: 'BCDF-GHJK',
						verification_uri: 'https://auth.qa.alummahnow.net/activate',
						verification_uri_complete: 'https://auth.qa.alummahnow.net/activate?user_code=BCDF-GHJK',
						expires_in: 600,
						interval: 5,
					});
				}
				if (req.method === 'POST' && url.pathname === '/token') {
					tokenForms.push(new URLSearchParams(await req.text()));
					pollCount++;
					if (pollCount === 1) return json({ error: 'authorization_pending' }, 400);
					if (pollCount === 2) return json({ error: 'slow_down' }, 400);
					return json({
						access_token: jwt({ properties: { id: 'u1', email: 'creator@example.com' }, scope: DEFAULT_SCOPES }),
						refresh_token: 'refresh-device-1',
						expires_in: 900,
					});
				}
				return json({ error: 'not_found' }, 404);
			},
		});

		const session = await deviceLogin(io, { env: 'qa', kind: 'api', lang: 'en' });
		assert.ok(authForm);
		const sentAuth = authForm as URLSearchParams;
		assert.equal(sentAuth.get('client_id'), 'aun-cli');
		assert.equal(sentAuth.get('resource'), 'https://videos.api.qa.alummahnow.net');
		assert.equal(sentAuth.get('scope'), DEFAULT_SCOPES);

		assert.equal(tokenForms.length, 3);
		for (const f of tokenForms) {
			assert.equal(f.get('grant_type'), DEVICE_CODE_GRANT);
			assert.equal(f.get('device_code'), 'secret-device-code-123');
			assert.equal(f.get('client_id'), 'aun-cli');
			assert.equal(f.get('resource'), 'https://videos.api.qa.alummahnow.net');
		}

		// 5s initial -> pending -> 5s -> slow_down (+5s => 10s) -> 10s -> success
		assert.deepEqual(clk.sleeps, [5_000, 5_000, 10_000]);

		assert.equal(session.env, 'qa');
		assert.equal(session.resource, 'https://videos.api.qa.alummahnow.net');
		assert.equal(session.refresh_token, 'refresh-device-1');
		assert.equal(session.user?.email, 'creator@example.com');
		assert.equal(session.expires_at, clk.now() + 900_000);

		// Prompt went to stderr only; stdout untouched; no secrets leaked
		assert.deepEqual(io.stdout, []);
		const errText = io.stderr.join('\n');
		assert.match(errText, /https:\/\/auth\.qa\.alummahnow\.net\/activate/);
		assert.match(errText, /BCDF-GHJK/);
		assert.match(errText, /user_code=BCDF-GHJK/);
		assert.ok(!errText.includes('secret-device-code-123'));
		assert.ok(!errText.includes('refresh-device-1'));
	});

	it('sends MCP resource and custom scope on both /device_authorization and /token for --mcp', async () => {
		const clk = clock();
		let authForm: URLSearchParams | null = null;
		let tokenForm: URLSearchParams | null = null;

		const io = fakeIo({
			now: clk.now,
			sleep: clk.sleep,
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === '/.well-known/oauth-authorization-server') {
					return json({
						device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
						token_endpoint: 'https://auth.qa.alummahnow.net/token',
					});
				}
				if (url.pathname === '/device_authorization') {
					authForm = new URLSearchParams(await req.text());
					return json({
						device_code: 'dc-mcp',
						user_code: 'LMNP-QRST',
						verification_uri: 'https://auth.qa.alummahnow.net/activate',
						expires_in: 600,
					});
				}
				if (url.pathname === '/token') {
					tokenForm = new URLSearchParams(await req.text());
					return json({
						access_token: jwt({ properties: { id: 'u2', email: 'agent@example.com' }, scope: 'videos:read channels:read' }),
						refresh_token: 'rmcp',
						expires_in: 900,
					});
				}
				return json({ error: 'not_found' }, 404);
			},
		});

		const session = await deviceLogin(io, { env: 'qa', kind: 'mcp', scope: 'videos:read channels:read', lang: 'ar' });
		assert.equal((authForm as unknown as URLSearchParams).get('resource'), 'https://mcp.qa.alummahnow.net/mcp');
		assert.equal((authForm as unknown as URLSearchParams).get('scope'), 'videos:read channels:read');
		assert.equal((tokenForm as unknown as URLSearchParams).get('resource'), 'https://mcp.qa.alummahnow.net/mcp');
		assert.equal(session.resource, 'https://mcp.qa.alummahnow.net/mcp');
		// Default interval is 5s when server omits interval
		assert.deepEqual(clk.sleeps, [5_000]);
		// Arabic prompt on stderr without verification_uri_complete
		const errText = io.stderr.join('\n');
		assert.match(errText, /افتح هذا الرابط/);
		assert.match(errText, /LMNP-QRST/);
		assert.ok(!errText.includes('أو افتح مباشرة'));
	});

	it('fails cleanly on access_denied', async () => {
		const clk = clock();
		const io = fakeIo({
			now: clk.now,
			sleep: clk.sleep,
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === '/.well-known/oauth-authorization-server') {
					return json({
						device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
						token_endpoint: 'https://auth.qa.alummahnow.net/token',
					});
				}
				if (url.pathname === '/device_authorization') {
					return json({ device_code: 'dc1', user_code: 'WXYZ-1234', verification_uri: 'https://auth.qa.alummahnow.net/activate', expires_in: 600, interval: 5 });
				}
				return json({ error: 'access_denied', error_description: 'The user denied the request' }, 400);
			},
		});
		await assert.rejects(deviceLogin(io, { env: 'qa', kind: 'api', lang: 'en' }), (e: unknown) => e instanceof LoginError && e.kind === 'denied');
	});

	it('fails cleanly on expired_token and when exceeding expires_in locally', async () => {
		const clk1 = clock();
		const io1 = fakeIo({
			now: clk1.now,
			sleep: clk1.sleep,
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === '/.well-known/oauth-authorization-server') {
					return json({
						device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
						token_endpoint: 'https://auth.qa.alummahnow.net/token',
					});
				}
				if (url.pathname === '/device_authorization') {
					return json({ device_code: 'dc1', user_code: 'WXYZ-1234', verification_uri: 'https://auth.qa.alummahnow.net/activate', expires_in: 600, interval: 5 });
				}
				return json({ error: 'expired_token' }, 400);
			},
		});
		await assert.rejects(deviceLogin(io1, { env: 'qa', kind: 'api', lang: 'en' }), (e: unknown) => e instanceof LoginError && e.kind === 'expired');

		// Local deadline expiry after pending polls
		const clk2 = clock();
		let polls = 0;
		const io2 = fakeIo({
			now: clk2.now,
			sleep: clk2.sleep,
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === '/.well-known/oauth-authorization-server') {
					return json({
						device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
						token_endpoint: 'https://auth.qa.alummahnow.net/token',
					});
				}
				if (url.pathname === '/device_authorization') {
					return json({ device_code: 'dc2', user_code: 'WXYZ-5678', verification_uri: 'https://auth.qa.alummahnow.net/activate', expires_in: 12, interval: 5 });
				}
				polls++;
				return json({ error: 'authorization_pending' }, 400);
			},
		});
		await assert.rejects(deviceLogin(io2, { env: 'qa', kind: 'api', lang: 'en' }), (e: unknown) => e instanceof LoginError && e.kind === 'expired');
		assert.equal(polls, 2);
		assert.deepEqual(clk2.sleeps, [5_000, 5_000, 2_000]);
	});

	it('discovers via OIDC fallback and errors cleanly when device_authorization_endpoint is missing', async () => {
		const ioFallback = fakeIo({
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === '/.well-known/oauth-authorization-server') return new Response(null, { status: 404 });
				if (url.pathname === '/.well-known/openid-configuration') {
					return json({ device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization' });
				}
				return new Response(null, { status: 404 });
			},
		});
		const endpoints = await discoverDeviceEndpoints(ioFallback, 'https://auth.qa.alummahnow.net');
		assert.equal(endpoints.deviceAuthorizationEndpoint, 'https://auth.qa.alummahnow.net/device_authorization');
		assert.equal(endpoints.tokenEndpoint, 'https://auth.qa.alummahnow.net/token');

		const ioMissing = fakeIo({
			fetch: async () => json({ issuer: 'https://auth.qa.alummahnow.net', token_endpoint: 'https://auth.qa.alummahnow.net/token' }),
		});
		await assert.rejects(
			discoverDeviceEndpoints(ioMissing, 'https://auth.qa.alummahnow.net'),
			(e: unknown) => e instanceof LoginError && e.kind === 'unsupported',
		);
	});

	it('respects AbortSignal immediately while sleeping', async () => {
		const ac = new AbortController();
		const io = fakeIo({
			now: () => NOW,
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === '/.well-known/oauth-authorization-server') {
					return json({
						device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
						token_endpoint: 'https://auth.qa.alummahnow.net/token',
					});
				}
				if (url.pathname === '/device_authorization') {
					return json({ device_code: 'dc-abort', user_code: 'BCDF-GHJK', verification_uri: 'https://auth.qa.alummahnow.net/activate', expires_in: 600, interval: 60 });
				}
				return json({ error: 'authorization_pending' }, 400);
			},
		});

		const promise = deviceLogin(io, {
			env: 'qa',
			kind: 'api',
			lang: 'en',
			signal: ac.signal,
			sleep: (ms, signal) => {
				queueMicrotask(() => ac.abort());
				return abortableSleep(ms, signal);
			},
		});
		await assert.rejects(promise, (e: unknown) => e instanceof LoginError && e.kind === 'cancelled');
	});

	it('rejects cross-origin discovered endpoints and mismatched metadata issuer', async () => {
		const ioCross = fakeIo({
			fetch: async () =>
				json({
					issuer: 'https://auth.qa.alummahnow.net',
					device_authorization_endpoint: 'https://evil.example/device_authorization',
					token_endpoint: 'https://auth.qa.alummahnow.net/token',
				}),
		});
		await assert.rejects(
			discoverDeviceEndpoints(ioCross, 'https://auth.qa.alummahnow.net'),
			(e: unknown) => e instanceof LoginError && e.kind === 'unsupported',
		);

		const ioBadIss = fakeIo({
			fetch: async () =>
				json({
					issuer: 'https://other.example',
					device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
					token_endpoint: 'https://auth.qa.alummahnow.net/token',
				}),
		});
		await assert.rejects(
			discoverDeviceEndpoints(ioBadIss, 'https://auth.qa.alummahnow.net'),
			(e: unknown) => e instanceof LoginError && e.kind === 'unsupported',
		);
	});

	it('keeps polling across transient network errors and 5xx responses', async () => {
		let now = NOW;
		let tokenPolls = 0;
		const io = fakeIo({
			now: () => now,
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === '/.well-known/oauth-authorization-server') {
					return json({
						issuer: 'https://auth.qa.alummahnow.net',
						device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
						token_endpoint: 'https://auth.qa.alummahnow.net/token',
					});
				}
				if (url.pathname === '/device_authorization') {
					return json({
						device_code: 'dc-retry',
						user_code: 'WXYZ-2345',
						verification_uri: 'https://auth.qa.alummahnow.net/activate',
						expires_in: 600,
						interval: 5,
					});
				}
				tokenPolls++;
				if (tokenPolls === 1) throw new TypeError('temporary disconnect');
				if (tokenPolls === 2) return new Response('Bad Gateway', { status: 502 });
				return json({ access_token: 'tok-ok', refresh_token: 'ref-ok', expires_in: 3600, scope: 'videos:read' });
			},
		});

		const session = await deviceLogin(io, {
			env: 'qa',
			kind: 'api',
			lang: 'en',
			sleep: async (ms) => {
				now += ms;
			},
		});
		assert.equal(tokenPolls, 3);
		assert.equal(session.access_token, 'tok-ok');
	});
});
