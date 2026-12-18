import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseArgs, Args, UsageError } from '../src/args';
import { arabicDigits, COPY, t } from '../src/copy';
import { writeConfig } from '../src/config';
import { main } from '../src/main';
import { accountFor, openStore } from '../src/store/index';
import { fakeIo, json, jwt, type FakeIo, type Route } from './helpers';

const CHANNELS = [
	{ id: 'ch1', userId: 'u1', name: 'First', handle: 'first', isMain: true, role: 'owner', capabilities: [] },
	{ id: 'ch2', userId: 'u2', name: 'Second', handle: 'second', isMain: false, role: 'admin', capabilities: [] },
];

async function signedIn(route: Route, extra: Parameters<typeof fakeIo>[0] = {}): Promise<FakeIo> {
	const io = fakeIo({ fetch: route, ...extra });
	const store = await openStore(io);
	await store.set(
		accountFor('default', 'api'),
		JSON.stringify({
			v: 1,
			env: 'qa',
			resource: 'https://videos.api.qa.alummahnow.net',
			access_token: jwt({ properties: { id: 'u1', email: 'a@example.com' }, scope: 'videos:read channels:read' }),
			refresh_token: 'refresh-secret',
			expires_at: Date.now() + 3_600_000,
			scope: 'videos:read channels:read',
			user: { id: 'u1', email: 'a@example.com' },
		}),
	);
	await writeConfig(io, { version: 1, profiles: { default: { env: 'qa' } } });
	return io;
}

const api = (handlers: Record<string, (req: Request) => Response | Promise<Response>>): Route => async (req) => {
	const u = new URL(req.url);
	const key = `${req.method} ${u.pathname}`;
	const h = handlers[key];
	if (!h) return json({ code: 'not_found', message: `no ${key}`, lang: 'en' }, 404);
	return h(req);
};

const run = (io: FakeIo, ...argv: string[]) => main(argv, () => io);

describe('arguments', () => {
	it('reads values, switches and lists; refuses unknown flags', () => {
		const a = new Args(parseArgs(['upload', 'x.mp4', '--title', 'T', '--draft', '--link', 'A=https://a', '--link=B=https://b']));
		assert.equal(a.str('title'), 'T');
		assert.equal(a.bool('draft'), true);
		assert.deepEqual(a.list('link'), ['A=https://a', 'B=https://b']);
		assert.deepEqual(a.positionals, ['upload', 'x.mp4']);
		const b = new Args(parseArgs(['--titel', 'T']));
		assert.throws(() => b.done(), UsageError);
		assert.throws(() => parseArgs(['--title']), UsageError);
	});
});

describe('copy', () => {
	it('every key has Arabic, with Arabic digits for numbers', () => {
		assert.deepEqual(Object.keys(COPY.ar).sort(), Object.keys(COPY.en).sort());
		assert.equal(t('ar', 'whoami_channels', { count: 12 }), 'القنوات: ١٢');
		assert.equal(arabicDigits('v 2026'), 'v ٢٠٢٦');
		for (const text of Object.values(COPY.ar)) assert.ok(!/فيديو/.test(text), 'the Arabic word for video is «مرئي»');
	});
});

describe('aun', () => {
	it('help, and exit 2 for an unknown command', async () => {
		const io = fakeIo({});
		assert.equal(await run(io, 'help'), 0);
		assert.match(io.stdout[0]!, /aun videos upload/);
		assert.equal(await run(io, 'nope'), 2);
	});

	it('not signed in: says how to sign in, exit 1', async () => {
		const io = fakeIo({});
		assert.equal(await run(io, 'channels', 'list', '--profile', 'work'), 1);
		assert.match(io.stderr.join('\n'), /aun auth login --profile work/);
	});

	it('channels list as JSON', async () => {
		const io = await signedIn(api({ 'GET /api/v1/channels/access': () => json({ success: true, data: CHANNELS }) }));
		assert.equal(await run(io, 'channels', 'list', '--json'), 0);
		assert.deepEqual(
			JSON.parse(io.stdout[0]!).channels.map((c: { id: string }) => c.id),
			['ch1', 'ch2'],
		);
	});

	it('several channels and none named: exit 2 listing them', async () => {
		const io = await signedIn(api({ 'GET /api/v1/channels/access': () => json({ success: true, data: CHANNELS }) }));
		assert.equal(await run(io, 'studio', 'brand-kit', 'get'), 2);
		assert.match(io.stderr.join('\n'), /ch1\s+@first/);
		assert.match(io.stderr.join('\n'), /ch2\s+@second/);
	});

	it('--channel @handle picks the channel and sends it as channelId', async () => {
		let channelHeader: string | null = null;
		const io = await signedIn(
			api({
				'GET /api/v1/channels/access': () => json({ success: true, data: CHANNELS }),
				'GET /api/v1/studio/brand-kit': (req) => {
					channelHeader = req.headers.get('channelId');
					return json({ success: true, data: {} });
				},
			}),
		);
		assert.equal(await run(io, 'studio', 'brand-kit', 'get', '--channel', '@second', '--json'), 0);
		assert.equal(channelHeader, 'ch2');
	});

	it('a team change without --yes and without a terminal: exit 2, nothing changed', async () => {
		let removed = false;
		const io = await signedIn(
			api({
				'GET /api/v1/channels/access': () => json({ success: true, data: [CHANNELS[0]] }),
				'DELETE /api/v1/channels/ch1/members/u9': () => {
					removed = true;
					return json({ success: true });
				},
			}),
		);
		assert.equal(await run(io, 'channels', 'members', 'remove', 'u9'), 2);
		assert.equal(removed, false);
		assert.match(io.stderr.join('\n'), /--yes/);
		assert.equal(await run(io, 'channels', 'members', 'remove', 'u9', '--yes'), 0);
		assert.equal(removed, true);
	});

	it('at a terminal, anything but yes cancels', async () => {
		const io = await signedIn(api({ 'GET /api/v1/channels/access': () => json({ success: true, data: [CHANNELS[0]] }) }), { interactive: true, answers: ['no'] });
		assert.equal(await run(io, 'channels', 'members', 'remove', 'u9'), 1);
		assert.match(io.stderr.join('\n'), /Nothing changed/);
	});

	it('nobody is made owner here', async () => {
		const io = await signedIn(api({}));
		assert.equal(await run(io, 'channels', 'members', 'invite', '--role', 'owner', '--email', 'b@example.com'), 2);
	});

	it('API errors show the API message; Arabic CLI copy uses «مرئي»', async () => {
		const io = await signedIn(api({ 'GET /api/v1/videos/v1/upload-status': () => json({ code: 'not_found', message: 'المرئي غير موجود', lang: 'ar' }, 404) }));
		assert.equal(await run(io, 'videos', 'status', 'v1', '--lang', 'ar'), 2);
		assert.match(io.stderr.join('\n'), /المرئي غير موجود/);
	});

	it('whoami never prints a token', async () => {
		const io = await signedIn(api({ 'GET /api/v1/channels/access': () => json({ success: true, data: CHANNELS }) }));
		assert.equal(await run(io, 'auth', 'whoami'), 0);
		const all = [...io.stdout, ...io.stderr].join('\n');
		assert.match(all, /a@example\.com/);
		assert.ok(!all.includes('refresh-secret'));
		assert.ok(!all.includes('eyJ'));
	});

	it('logout revokes the refresh token and forgets the profile', async () => {
		let revoked: URLSearchParams | null = null;
		const io = await signedIn(async (req) => {
			if (new URL(req.url).pathname === '/token/revoke') revoked = new URLSearchParams(await req.text());
			return new Response(null, { status: 200 });
		});
		assert.equal(await run(io, 'auth', 'logout'), 0);
		const sent = revoked as unknown as URLSearchParams;
		assert.equal(sent.get('token'), 'refresh-secret');
		assert.equal(sent.get('client_id'), 'aun-cli');
		assert.equal(await run(io, 'channels', 'list'), 1);
	});

	it('auth login --device --json prints instructions to stderr, clean JSON to stdout, and saves tokens to credential store', async () => {
		let now = 1_800_000_000_000;
		const sleeps: number[] = [];
		const tokenRequests: URLSearchParams[] = [];
		let authRequest: URLSearchParams | null = null;
		let polls = 0;

		const io = fakeIo({
			now: () => now,
			sleep: async (ms) => {
				sleeps.push(ms);
				now += ms;
			},
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === '/.well-known/oauth-authorization-server') {
					return json({
						device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
						token_endpoint: 'https://auth.qa.alummahnow.net/token',
					});
				}
				if (url.pathname === '/device_authorization') {
					authRequest = new URLSearchParams(await req.text());
					return json({
						device_code: 'dc-cli-1',
						user_code: 'BCDF-GHJK',
						verification_uri: 'https://auth.qa.alummahnow.net/activate',
						verification_uri_complete: 'https://auth.qa.alummahnow.net/activate?user_code=BCDF-GHJK',
						expires_in: 600,
						interval: 5,
					});
				}
				if (url.pathname === '/token') {
					tokenRequests.push(new URLSearchParams(await req.text()));
					polls++;
					if (polls === 1) return json({ error: 'authorization_pending' }, 400);
					if (polls === 2) return json({ error: 'slow_down' }, 400);
					return json({
						access_token: jwt({ properties: { id: 'u1', email: 'headless@example.com' }, scope: 'videos:read videos:write channels:read' }),
						refresh_token: 'refresh-cli-device',
						expires_in: 900,
					});
				}
				return json({ error: 'not_found' }, 404);
			},
		});

		assert.equal(await run(io, 'auth', 'login', '--device', '--env', 'qa', '--json'), 0);

		// stdout is strictly valid JSON with no device instructions mixed in
		assert.equal(io.stdout.length, 1);
		const parsed = JSON.parse(io.stdout[0]!) as { profile: string; env: string; kind: string; user: { id: string; email: string }; scope: string };
		assert.deepEqual(parsed, {
			profile: 'default',
			env: 'qa',
			kind: 'api',
			user: { id: 'u1', email: 'headless@example.com' },
			scope: 'videos:read videos:write channels:read',
		});

		// stderr carries verification_uri, user_code, verification_uri_complete, and never any secret token
		const errText = io.stderr.join('\n');
		assert.match(errText, /https:\/\/auth\.qa\.alummahnow\.net\/activate/);
		assert.match(errText, /BCDF-GHJK/);
		assert.match(errText, /user_code=BCDF-GHJK/);
		assert.ok(![...io.stdout, ...io.stderr].some((l) => l.includes('refresh-cli-device') || l.includes('dc-cli-1') || l.includes('eyJ')));

		// resource sent on both endpoints, slow_down backed off by +5s
		assert.equal((authRequest as unknown as URLSearchParams).get('resource'), 'https://videos.api.qa.alummahnow.net');
		assert.equal(tokenRequests.length, 3);
		assert.equal(tokenRequests[0]!.get('resource'), 'https://videos.api.qa.alummahnow.net');
		assert.deepEqual(sleeps, [5_000, 5_000, 10_000]);

		// Saved in credential store under aun:default:api
		const store = await openStore(io);
		const saved = JSON.parse((await store.get(accountFor('default', 'api')))!) as { resource: string; refresh_token: string };
		assert.equal(saved.resource, 'https://videos.api.qa.alummahnow.net');
		assert.equal(saved.refresh_token, 'refresh-cli-device');
	});

	it('auth login --device --mcp saves under :mcp with the MCP resource', async () => {
		let now = 1_800_000_000_000;
		const io = fakeIo({
			now: () => now,
			sleep: async (ms) => {
				now += ms;
			},
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === '/.well-known/oauth-authorization-server') {
					return json({
						device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
						token_endpoint: 'https://auth.qa.alummahnow.net/token',
					});
				}
				if (url.pathname === '/device_authorization') {
					const f = new URLSearchParams(await req.text());
					assert.equal(f.get('resource'), 'https://mcp.qa.alummahnow.net/mcp');
					return json({ device_code: 'dc-mcp', user_code: 'QRST-VWXZ', verification_uri: 'https://auth.qa.alummahnow.net/activate', expires_in: 600, interval: 5 });
				}
				const f = new URLSearchParams(await req.text());
				assert.equal(f.get('resource'), 'https://mcp.qa.alummahnow.net/mcp');
				return json({ access_token: jwt({ properties: { id: 'u1', email: 'a@example.com' }, scope: 'videos:read' }), refresh_token: 'rmcp-1', expires_in: 900 });
			},
		});

		assert.equal(await run(io, 'auth', 'login', '--device', '--mcp', '--env', 'qa'), 0);
		assert.match(io.stdout.join('\n'), /aun mcp/);
		const store = await openStore(io);
		const saved = JSON.parse((await store.get(accountFor('default', 'mcp')))!) as { resource: string; refresh_token: string };
		assert.equal(saved.resource, 'https://mcp.qa.alummahnow.net/mcp');
		assert.equal(saved.refresh_token, 'rmcp-1');
		assert.equal(await store.get(accountFor('default', 'api')), null);
	});

	it('auth login --device fails closed when neither keyring nor AUN_KEYRING_PASSPHRASE is available', async () => {
		let fetched = false;
		const io = fakeIo({
			env: { AUN_CREDENTIAL_STORE: '', AUN_KEYRING_PASSPHRASE: '' },
			fetch: async () => {
				fetched = true;
				return json({});
			},
		});
		assert.equal(await run(io, 'auth', 'login', '--device', '--env', 'qa'), 1);
		assert.equal(fetched, false, 'must fail before starting device authorization');
		assert.match(io.stderr.join('\n'), /AUN_KEYRING_PASSPHRASE/);
	});

	it('auth login --device surfaces access_denied, expired_token, and unsupported discovery with exit 1', async () => {
		const runWithTokenError = async (errorCode: string, lang: 'en' | 'ar' = 'en') => {
			let now = 1_800_000_000_000;
			const io = fakeIo({
				now: () => now,
				sleep: async (ms) => {
					now += ms;
				},
				fetch: async (req) => {
					const url = new URL(req.url);
					if (url.pathname === '/.well-known/oauth-authorization-server') {
						return json({
							device_authorization_endpoint: 'https://auth.qa.alummahnow.net/device_authorization',
							token_endpoint: 'https://auth.qa.alummahnow.net/token',
						});
					}
					if (url.pathname === '/device_authorization') {
						return json({ device_code: 'dc', user_code: 'BCDF-GHJK', verification_uri: 'https://auth.qa.alummahnow.net/activate', expires_in: 600, interval: 5 });
					}
					return json({ error: errorCode }, 400);
				},
			});
			const code = await run(io, 'auth', 'login', '--device', '--env', 'qa', '--lang', lang);
			return { code, io };
		};

		const denied = await runWithTokenError('access_denied', 'en');
		assert.equal(denied.code, 1);
		assert.equal(denied.io.stdout.length, 0);
		assert.match(denied.io.stderr.join('\n'), /denied/i);

		const expired = await runWithTokenError('expired_token', 'ar');
		assert.equal(expired.code, 1);
		assert.equal(expired.io.stdout.length, 0);
		assert.match(expired.io.stderr.join('\n'), /انتهت صلاحية رمز تسجيل الدخول/);

		const ioUnsupported = fakeIo({
			fetch: async () => json({ issuer: 'https://auth.qa.alummahnow.net', token_endpoint: 'https://auth.qa.alummahnow.net/token' }),
		});
		assert.equal(await run(ioUnsupported, 'auth', 'login', '--device', '--env', 'qa'), 1);
		assert.match(ioUnsupported.stderr.join('\n'), /Device sign-in is not available/);
	});
});
