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
});
