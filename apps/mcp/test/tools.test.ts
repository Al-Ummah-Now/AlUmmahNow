import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EXTRA_OPERATIONS, OPERATIONS } from '@al-ummah/api-client';
import { agentScopeFor } from '@al-ummah/shared-types';
import { route } from '../src/index';
import { fetchImage, isBlockedHost } from '../src/tools/group-b';
import { buildRegistry, REMOTE_TOOLS } from '../src/tools/registry';
import { fakeBackends, legacyRequest, makeEnv, MODERN_META, modernRequest, ONE_CHANNEL, openRelay, resetAll, token, TWO_CHANNELS } from './helpers';

beforeEach(resetAll);

const WRITE = token({ scope: 'channels:read channels:write videos:read videos:write' });
const pulled = { success: true, result: { videoId: 'vid_1', status: 'pulling', bytes: 1000 } };

function api(channels: unknown, extra: (req: Request, url: URL) => Response | null = () => null) {
	return (req: Request, url: URL) => {
		const hit = extra(req, url);
		if (hit) return hit;
		if (url.pathname === '/api/v1/channels/access') return Response.json(channels);
		if (url.pathname === '/api/v1/videos/upload/pull') return Response.json(pulled, { status: 202 });
		return Response.json({ success: true, data: { ok: true } });
	};
}

describe('registry', () => {
	test('every operation a tool calls is open to agents under one of the tool’s scopes', () => {
		const registry = buildRegistry();
		assert.ok(registry.size >= 16);
		for (const tool of registry.values()) {
			for (const op of tool.operations) {
				const def = ({ ...OPERATIONS, ...EXTRA_OPERATIONS } as Record<string, { method: string; path: string }>)[op];
				assert.ok(def, `${tool.name}: unknown operation ${op}`);
				const scope = agentScopeFor(def.method, def.path);
				assert.ok(scope, `${tool.name}: ${op} is not open to agents`);
				// aun_whoami reads features with videos:read when the token has it, channels otherwise
				// A videos write tool may read the video first (visibility, length)
				const readsFirst = scope === 'videos:read' && tool.scopes.some((s) => s.startsWith('videos:'));
				if (tool.name !== 'aun_whoami' && op !== 'get_ChannelAccessList' && !readsFirst) assert.ok(tool.scopes.includes(scope), `${tool.name}: ${op} needs ${scope}`);
			}
		}
	});

	test('two providers offering one name, a bad name or an unknown scope are refused', () => {
		assert.throws(() => buildRegistry([REMOTE_TOOLS, REMOTE_TOOLS]), /offered by two providers/);
		const bad = { name: 'x', tools: () => [{ ...REMOTE_TOOLS.tools()[0], name: 'Bad-Name' }] };
		assert.throws(() => buildRegistry([bad]), /snake_case/);
		const scope = { name: 'x', tools: () => [{ ...REMOTE_TOOLS.tools()[0], scopes: ['videos:everything'] }] };
		assert.throws(() => buildRegistry([scope]), /unknown scope/);
	});
});

describe('tool calls', () => {
	test('the person’s token is exchanged once for a videos API token; the API sees the app, locale and channel', async () => {
		const env = makeEnv();
		const b = fakeBackends(api(ONE_CHANNEL));
		const call = () => modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: { url: 'https://cdn.example.com/a.mp4', title: 'A' } }, { token: WRITE, headers: { 'X-App-Locale': 'ar' } });
		const res = await route(call(), env, b);
		const body = (await res.json()) as any;
		assert.equal(res.status, 200);
		assert.equal(body.result.resultType, 'complete');
		assert.equal(body.result.isError, false);
		assert.equal(body.result.structuredContent.videoId, 'vid_1');
		assert.equal(body.result.structuredContent.channelId, 'ch_a');

		assert.equal(b.authCalls.length, 1);
		const form = new URLSearchParams(b.authCalls[0].body);
		assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange');
		assert.equal(form.get('resource'), 'https://videos.api.qa.alummahnow.net');
		assert.equal(form.get('subject_token_type'), 'urn:ietf:params:oauth:token-type:access_token');
		assert.equal(b.authCalls[0].headers.get('authorization'), `Basic ${btoa('mcp-gateway-qa:gateway-secret')}`);

		const pull = b.apiCalls.find((c) => c.url.endsWith('/api/v1/videos/upload/pull'))!;
		assert.equal(pull.headers.get('authorization'), 'Bearer videos-token');
		assert.equal(pull.headers.get('x-aun-client'), 'aun-mcp/0.1.0');
		assert.equal(pull.headers.get('x-app-locale'), 'ar');
		assert.equal(pull.headers.get('channelid'), 'ch_a');

		await route(call(), env, b);
		assert.equal(b.authCalls.length, 1, 'the exchanged token is reused while it is fresh');
	});

	test('a write without its scope: 403 insufficient_scope with the step-up challenge, also in _meta', async () => {
		const res = await route(modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: { url: 'https://cdn.example.com/a.mp4', title: 'A' } }), makeEnv(), fakeBackends(api(ONE_CHANNEL)));
		assert.equal(res.status, 403);
		const challenge = res.headers.get('WWW-Authenticate') ?? '';
		assert.match(challenge, /^Bearer error="insufficient_scope", scope="videos:read videos:write channels:read", resource_metadata=/);
		const body = (await res.json()) as any;
		assert.equal(body.result.isError, true);
		assert.deepEqual(body.result._meta['mcp/www_authenticate'], [challenge]);
	});

	test('invalid arguments come back as a tool error the model can fix', async () => {
		const res = await route(modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: { url: 'not a url' } }, { token: WRITE }), makeEnv(), fakeBackends(api(ONE_CHANNEL)));
		const body = (await res.json()) as any;
		assert.equal(body.result.isError, true);
		assert.equal(body.result.structuredContent.error.code, 'invalid_arguments');
		assert.match(body.result.structuredContent.error.message, /url/);
	});

	test('an unknown tool is a protocol error (-32602)', async () => {
		const res = await route(modernRequest('tools/call', { name: 'aun_delete_channel', arguments: {} }, { token: WRITE }), makeEnv());
		assert.equal(((await res.json()) as any).error.code, -32602);
	});

	test('API errors keep their code, localized message and action', async () => {
		const b = fakeBackends(
			api(ONE_CHANNEL, (_req, url) =>
				url.pathname.endsWith('/upload/pull')
					? Response.json({ success: false, code: 'agent_quota_daily', message: 'وصلت إلى الحد اليومي', lang: 'ar', action: 'retry', retryAfter: 3600 }, { status: 429 })
					: null,
			),
		);
		const res = await route(modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: { url: 'https://cdn.example.com/a.mp4', title: 'A' } }, { token: WRITE }), makeEnv(), b);
		const err = ((await res.json()) as any).result.structuredContent.error;
		assert.deepEqual(err, { code: 'agent_quota_daily', message: 'وصلت إلى الحد اليومي', action: 'retry', status: 429, retryAfter: 3600 });
	});

	test('Auth refusing the exchange (sign-in ended): 401 so the client connects again', async () => {
		const b = fakeBackends(api(ONE_CHANNEL), { exchange: () => Response.json({ error: 'invalid_grant' }, { status: 400 }) });
		const res = await route(modernRequest('tools/call', { name: 'aun_list_channels', arguments: {} }), makeEnv(), b);
		assert.equal(res.status, 401);
		assert.match(res.headers.get('WWW-Authenticate') ?? '', /error="invalid_token"/);
	});

	test('Auth unreachable: a retryable service_unavailable tool error, never a call without exchange', async () => {
		const b = fakeBackends(api(ONE_CHANNEL), { exchange: () => new Response('down', { status: 503 }) });
		const res = await route(modernRequest('tools/call', { name: 'aun_list_channels', arguments: {} }), makeEnv(), b);
		const body = (await res.json()) as any;
		assert.equal(body.result.structuredContent.error.code, 'service_unavailable');
		assert.equal(b.apiCalls.length, 0);
	});

	test('the client secret still the `unset` placeholder: service_unavailable without asking Auth', async () => {
		const b = fakeBackends(api(ONE_CHANNEL));
		const placeholder = { get: async () => 'unset' };
		for (const secret of ['unset', placeholder]) {
			const env = makeEnv({ AGENT_MCP_CLIENT_SECRET: secret });
			const res = await route(modernRequest('tools/call', { name: 'aun_list_channels', arguments: {} }), env, b);
			assert.equal(((await res.json()) as any).result.structuredContent.error.code, 'service_unavailable');
		}
		assert.equal(b.authCalls.length, 0);
		assert.equal(b.apiCalls.length, 0);
	});
});

describe('acting channel (§5.1)', () => {
	test('several channels and no channel_id: MRTR asks with a signed requestState; the answer is used', async () => {
		const env = makeEnv();
		const b = fakeBackends(api(TWO_CHANNELS));
		const args = { url: 'https://cdn.example.com/a.mp4', title: 'A' };
		const first = (await (await route(modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: args }, { token: WRITE }), env, b)).json()) as any;
		assert.equal(first.result.resultType, 'input_required');
		const ask = first.result.inputRequests.channel;
		assert.equal(ask.method, 'elicitation/create');
		assert.deepEqual(ask.params.requestedSchema.properties.channel_id.oneOf.map((o: any) => o.const), ['ch_a', 'ch_b']);
		assert.ok(first.result.requestState);
		assert.equal(b.apiCalls.filter((c) => c.url.endsWith('/pull')).length, 0);

		const second = (await (
			await route(
				modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: args, inputResponses: { channel: { action: 'accept', content: { channel_id: 'ch_b' } } }, requestState: first.result.requestState }, { token: WRITE }),
				env,
				b,
			)
		).json()) as any;
		assert.equal(second.result.resultType, 'complete');
		assert.equal(b.apiCalls.find((c) => c.url.endsWith('/pull'))!.headers.get('channelid'), 'ch_b');
	});

	test('a channel the person can’t act as is refused before any write', async () => {
		const b = fakeBackends(api(TWO_CHANNELS));
		const res = await route(modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: { url: 'https://cdn.example.com/a.mp4', title: 'A', channel_id: 'ch_z' } }, { token: WRITE }), makeEnv(), b);
		assert.equal(((await res.json()) as any).result.structuredContent.error.code, 'channel_not_accessible');
		assert.equal(b.apiCalls.filter((c) => c.url.endsWith('/pull')).length, 0);
	});

	test('without form elicitation (2025-11-25) the error lists the channels to pass', async () => {
		const res = await route(legacyRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: { url: 'https://cdn.example.com/a.mp4', title: 'A' } }, { token: WRITE }), makeEnv(), fakeBackends(api(TWO_CHANNELS)));
		const body = (await res.json()) as any;
		assert.equal(body.result.isError, true);
		assert.equal(body.result.structuredContent.error.code, 'channel_required');
		assert.deepEqual(body.result.structuredContent.error.channels.map((c: any) => c.id), ['ch_a', 'ch_b']);
	});
});

describe('confirmations (§5.4)', () => {
	const remove = { action: 'remove', channel_id: 'ch_a', user_id: 'usr_9' };
	const removed = (b: ReturnType<typeof fakeBackends>) => b.apiCalls.filter((c) => c.method === 'DELETE' && c.url.endsWith('/members/usr_9')).length;

	test('2025-11-25: a single-use confirm_token bound to the same arguments', async () => {
		const env = makeEnv();
		const b = fakeBackends(api(ONE_CHANNEL));
		const first = (await (await route(legacyRequest('tools/call', { name: 'aun_manage_channel_members', arguments: remove }, { token: WRITE }), env, b)).json()) as any;
		assert.equal(first.result.structuredContent.status, 'confirmation_required');
		const confirmToken = first.result.structuredContent.confirm_token;
		assert.match(first.result.content[0].text, /confirm_token/);
		assert.equal(removed(b), 0);

		const other = (await (await route(legacyRequest('tools/call', { name: 'aun_manage_channel_members', arguments: { ...remove, user_id: 'usr_8', confirm_token: confirmToken } }, { token: WRITE }), env, b)).json()) as any;
		assert.equal(other.result.structuredContent.status, 'confirmation_required', 'a token is not good for other arguments');

		const ok = (await (await route(legacyRequest('tools/call', { name: 'aun_manage_channel_members', arguments: { ...remove, confirm_token: confirmToken } }, { token: WRITE }), env, b)).json()) as any;
		assert.equal(ok.result.isError, false);
		assert.equal(removed(b), 1);

		const replay = (await (await route(legacyRequest('tools/call', { name: 'aun_manage_channel_members', arguments: { ...remove, confirm_token: confirmToken } }, { token: WRITE }), env, b)).json()) as any;
		assert.equal(replay.result.structuredContent.status, 'confirmation_required', 'a used token asks again');
		assert.equal(removed(b), 1);
	});

	test('2026-07-28: the person declines, nothing changes; a forged requestState carries no answer', async () => {
		const env = makeEnv();
		const b = fakeBackends(api(ONE_CHANNEL));
		const first = (await (await route(modernRequest('tools/call', { name: 'aun_manage_channel_members', arguments: remove }, { token: WRITE }), env, b)).json()) as any;
		assert.equal(first.result.resultType, 'input_required');
		const key = Object.keys(first.result.inputRequests)[0];
		assert.equal(key, 'confirm:member');

		const declined = (await (
			await route(modernRequest('tools/call', { name: 'aun_manage_channel_members', arguments: remove, inputResponses: { [key]: { action: 'decline' } }, requestState: first.result.requestState }, { token: WRITE }), env, b)
		).json()) as any;
		assert.equal(declined.result.structuredContent.status, 'cancelled');
		assert.equal(removed(b), 0);

		const forged = (await (
			await route(modernRequest('tools/call', { name: 'aun_manage_channel_members', arguments: remove, requestState: `${first.result.requestState.split('.')[0]}.AAAA` }, { token: WRITE }), env, b)
		).json()) as any;
		assert.equal(forged.result.resultType, 'input_required');

		const accepted = (await (
			await route(modernRequest('tools/call', { name: 'aun_manage_channel_members', arguments: remove, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } }, requestState: first.result.requestState }, { token: WRITE }), env, b)
		).json()) as any;
		assert.equal(accepted.result.isError, false);
		assert.equal(removed(b), 1);
	});

	test('nobody is ever made owner', async () => {
		const res = await route(modernRequest('tools/call', { name: 'aun_manage_channel_members', arguments: { action: 'set_role', channel_id: 'ch_a', user_id: 'usr_9', role: 'owner' } }, { token: WRITE }), makeEnv(), fakeBackends(api(ONE_CHANNEL)));
		assert.equal(((await res.json()) as any).result.structuredContent.error.code, 'owner_role_refused');
	});
});

describe('idempotency_key', () => {
	test('the same key and arguments return the first result; other arguments are refused', async () => {
		const env = makeEnv();
		const b = fakeBackends(api(ONE_CHANNEL));
		const args = { url: 'https://cdn.example.com/a.mp4', title: 'A', idempotency_key: 'pull-1' };
		const one = (await (await route(modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: args }, { token: WRITE }), env, b)).json()) as any;
		const two = (await (await route(modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: args }, { token: WRITE }), env, b)).json()) as any;
		assert.deepEqual(two.result.structuredContent, one.result.structuredContent);
		assert.equal(b.apiCalls.filter((c) => c.url.endsWith('/pull')).length, 1);

		const clash = (await (await route(modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: { ...args, title: 'B' } }, { token: WRITE }), env, b)).json()) as any;
		assert.equal(clash.result.structuredContent.error.code, 'idempotency_conflict');
	});
});

describe('thumbnail links', () => {
	test('only public HTTPS hosts', () => {
		for (const h of ['localhost', '127.0.0.1', '10.0.0.1', '[::1]', 'printer', 'db.internal', 'x.local']) assert.ok(isBlockedHost(h), h);
		assert.ok(!isBlockedHost('cdn.example.com'));
	});

	test('fetchImage: http, a redirect to a blocked host, a non-image and anything over 2 MB are refused', async () => {
		const png = new Uint8Array([137, 80, 78, 71]);
		const fetcher = async (req: Request) => {
			const u = new URL(req.url);
			if (u.pathname === '/ok.png') return new Response(png, { headers: { 'content-type': 'image/png' } });
			if (u.pathname === '/hop') return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/ok.png' } });
			if (u.pathname === '/page') return new Response('<html>', { headers: { 'content-type': 'text/html' } });
			if (u.pathname === '/big') return new Response(new Uint8Array(2 * 1024 * 1024 + 1), { headers: { 'content-type': 'image/jpeg' } });
			return new Response(null, { status: 404 });
		};
		assert.deepEqual((await fetchImage('https://cdn.example.com/ok.png', fetcher))?.type, 'image/png');
		assert.equal(await fetchImage('http://cdn.example.com/ok.png', fetcher), null);
		assert.equal(await fetchImage('https://cdn.example.com/hop', fetcher), null);
		assert.equal(await fetchImage('https://cdn.example.com/page', fetcher), null);
		assert.equal(await fetchImage('https://cdn.example.com/big', fetcher), null);
	});
});

describe('group C: videos', () => {
	const PUBLISH = token({ scope: 'channels:read videos:read videos:write videos:publish videos:delete' });
	const privateVideo = (_req: Request, url: URL) =>
		url.pathname === '/api/v1/videos/v1' && _req.method === 'GET' ? Response.json({ id: 'v1', title: 'Tafsir 1', isPublic: false, duration: 125 }) : null;
	const puts = (b: ReturnType<typeof fakeBackends>) => b.apiCalls.filter((c) => c.method === 'PUT' && c.url.endsWith('/api/v1/videos/v1'));

	test('making a private video public needs videos:publish, with the step-up challenge', async () => {
		const b = fakeBackends(api(ONE_CHANNEL, privateVideo));
		const res = await route(modernRequest('tools/call', { name: 'aun_update_video', arguments: { video_id: 'v1', visibility: 'public' } }, { token: WRITE }), makeEnv(), b);
		assert.equal(res.status, 403);
		assert.match(res.headers.get('WWW-Authenticate') ?? '', /insufficient_scope.*videos:publish/);
		assert.equal(((await res.json()) as any).result.structuredContent.error.scope, 'videos:publish');
		assert.equal(puts(b).length, 0);
	});

	test('with videos:publish the person confirms first; other edits need no confirmation', async () => {
		const env = makeEnv();
		const b = fakeBackends(api(ONE_CHANNEL, privateVideo));
		const args = { video_id: 'v1', visibility: 'public' };
		const first = (await (await route(modernRequest('tools/call', { name: 'aun_update_video', arguments: args }, { token: PUBLISH }), env, b)).json()) as any;
		assert.equal(first.result.resultType, 'input_required');
		assert.match(first.result.inputRequests['confirm:publish'].params.message, /Tafsir 1/);
		assert.equal(puts(b).length, 0);
		const ok = (await (
			await route(modernRequest('tools/call', { name: 'aun_update_video', arguments: args, inputResponses: { 'confirm:publish': { action: 'accept', content: { confirm: true } } }, requestState: first.result.requestState }, { token: PUBLISH }), env, b)
		).json()) as any;
		assert.equal(ok.result.isError, false);
		assert.deepEqual(JSON.parse(puts(b)[0].body), { visibility: 'public' });

		const title = (await (await route(modernRequest('tools/call', { name: 'aun_update_video', arguments: { video_id: 'v1', title: 'New', tags: ['a'] } }, { token: WRITE }), env, b)).json()) as any;
		assert.equal(title.result.resultType, 'complete');
		assert.deepEqual(JSON.parse(puts(b)[1].body), { title: 'New', tags: ['a'] });
	});

	test('chapters run to the next start and the last to the video’s end', async () => {
		const b = fakeBackends(api(ONE_CHANNEL, privateVideo));
		const chapters = [{ start: 60, title: 'Two' }, { start: 0, title: 'One', title_localized: { ar: 'الأول' } }];
		const res = (await (await route(modernRequest('tools/call', { name: 'aun_set_chapters', arguments: { video_id: 'v1', chapters } }, { token: WRITE }), makeEnv(), b)).json()) as any;
		assert.equal(res.result.isError, false);
		const sent = JSON.parse(b.apiCalls.find((c) => c.url.endsWith('/api/v1/videos/v1/chapters'))!.body).chapters;
		assert.deepEqual(sent.map((c: any) => [c.startTime, c.endTime, c.title]), [[0, 60, 'One'], [60, 125, 'Two']]);
		assert.deepEqual(sent[0].titleLocalized, { ar: 'الأول' });
		assert.match(sent[0].id, /^[0-9a-f-]{36}$/);
	});

	test('one video to Trash is not confirmed; several are', async () => {
		const env = makeEnv();
		const b = fakeBackends(api(ONE_CHANNEL));
		const one = (await (await route(legacyRequest('tools/call', { name: 'aun_delete_video', arguments: { video_id: 'v1' } }, { token: PUBLISH }), env, b)).json()) as any;
		assert.equal(one.result.isError, false);
		const del = b.apiCalls.find((c) => c.method === 'DELETE' && c.url.endsWith('/api/v1/videos/v1'))!;
		assert.equal(del.headers.get('channelid'), 'ch_a');

		const bulk = { action: 'delete', video_ids: ['v1', 'v2'] };
		const ask = (await (await route(legacyRequest('tools/call', { name: 'aun_bulk_videos', arguments: bulk }, { token: PUBLISH }), env, b)).json()) as any;
		assert.equal(ask.result.structuredContent.status, 'confirmation_required');
		assert.match(ask.result.structuredContent.message, /Move 2 videos to Trash/);
		assert.equal(b.apiCalls.filter((c) => c.url.endsWith('/bulk-delete')).length, 0);
		const done = (await (await route(legacyRequest('tools/call', { name: 'aun_bulk_videos', arguments: { ...bulk, confirm_token: ask.result.structuredContent.confirm_token } }, { token: PUBLISH }), env, b)).json()) as any;
		assert.equal(done.result.isError, false);
		assert.deepEqual(JSON.parse(b.apiCalls.find((c) => c.url.endsWith('/bulk-delete'))!.body), { videoIds: ['v1', 'v2'] });
	});

	test('each action asks for its own scope', async () => {
		const b = fakeBackends(api(ONE_CHANNEL));
		const READ = token({ scope: 'channels:read videos:read' });
		const listed = await route(modernRequest('tools/call', { name: 'aun_publish_or_schedule', arguments: { action: 'list_scheduled' } }, { token: READ }), makeEnv(), b);
		assert.equal(listed.status, 200);
		const schedule = await route(modernRequest('tools/call', { name: 'aun_publish_or_schedule', arguments: { action: 'schedule', video_id: 'v1', at: '2026-12-10T09:00:00+03:00', timezone: 'Asia/Riyadh' } }, { token: WRITE }), makeEnv(), b);
		assert.equal(schedule.status, 403);
		const restore = await route(modernRequest('tools/call', { name: 'aun_bulk_videos', arguments: { action: 'restore', video_ids: ['v1'] } }, { token: WRITE }), makeEnv(), b);
		assert.match(restore.headers.get('WWW-Authenticate') ?? '', /videos:delete/);
	});

	test('deleting all notes is confirmed; Arabic copy uses Arabic digits', async () => {
		const env = makeEnv();
		const b = fakeBackends(api(ONE_CHANNEL));
		const ask = (await (await route(legacyRequest('tools/call', { name: 'aun_manage_notes', arguments: { action: 'delete_all' } }, { token: WRITE }), env, b)).json()) as any;
		assert.equal(ask.result.structuredContent.status, 'confirmation_required');
		assert.equal(b.apiCalls.filter((c) => c.method === 'DELETE').length, 0);
		const ar = (await (await route(legacyRequest('tools/call', { name: 'aun_bulk_videos', arguments: { action: 'delete', video_ids: ['v1', 'v2', 'v3'] } }, { token: PUBLISH, headers: { 'X-App-Locale': 'ar' } }), env, b)).json()) as any;
		assert.match(ar.result.structuredContent.message, /٣/);
	});
});

describe('group D: captions and Quran settings', () => {
	const CAPTIONS = token({ scope: 'channels:read videos:read captions:write' });

	test('captions go up as a multipart file with the language; too large is refused before any call', async () => {
		const b = fakeBackends(api(ONE_CHANNEL));
		const vtt = 'WEBVTT\n\n00:00.000 --> 00:02.000\nBismillah\n';
		const res = (await (await route(modernRequest('tools/call', { name: 'aun_upload_captions', arguments: { action: 'upload', video_id: 'v1', language: 'ar', content: vtt, is_default: true } }, { token: CAPTIONS }), makeEnv(), b)).json()) as any;
		assert.equal(res.result.isError, false);
		const up = b.apiCalls.find((c) => c.url.endsWith('/api/v1/videos/v1/subtitles'))!;
		assert.match(up.headers.get('content-type') ?? '', /^multipart\/form-data/);
		assert.match(up.body, /name="subtitle"; filename="ar\.vtt"/);
		assert.match(up.body, /name="isDefault"\r\n\r\ntrue/);

		const big = 'ب'.repeat(8_400_000); // 16.8 MB in UTF-8, under the character limit
		const tooBig = (await (await route(modernRequest('tools/call', { name: 'aun_upload_captions', arguments: { action: 'upload', video_id: 'v1', language: 'ar', content: big } }, { token: CAPTIONS }), makeEnv(), b)).json()) as any;
		assert.equal(tooBig.result.isError, true);
		assert.equal(b.apiCalls.filter((c) => c.url.endsWith('/subtitles')).length, 1);
	});

	test('reading needs channels:read; changing a channel’s Quran translation needs captions:write', async () => {
		const b = fakeBackends(api(ONE_CHANNEL));
		const READ = token({ scope: 'channels:read videos:read' });
		const get = (await (await route(modernRequest('tools/call', { name: 'aun_manage_quran_settings', arguments: { action: 'get' } }, { token: READ }), makeEnv(), b)).json()) as any;
		assert.equal(get.result.isError, false);
		assert.ok(b.apiCalls.some((c) => c.url.endsWith('/api/v1/channels/ch_a/quran-translations')));
		const set = await route(modernRequest('tools/call', { name: 'aun_manage_quran_settings', arguments: { action: 'set', language: 'en', translation_id: 20 } }, { token: READ }), makeEnv(), b);
		assert.equal(set.status, 403);
		const ok = (await (await route(modernRequest('tools/call', { name: 'aun_manage_quran_settings', arguments: { action: 'set', language: 'en', translation_id: 20 } }, { token: CAPTIONS }), makeEnv(), b)).json()) as any;
		assert.equal(ok.result.isError, false);
		assert.deepEqual(JSON.parse(b.apiCalls.find((c) => c.method === 'PUT' && c.url.endsWith('/quran-translations/en'))!.body), { id: 20 });
	});

	test('translate sends the source and target languages; bulk titles act as the channel', async () => {
		const b = fakeBackends(api(ONE_CHANNEL));
		await route(modernRequest('tools/call', { name: 'aun_start_caption_job', arguments: { action: 'translate', video_id: 'v1', source_language: 'ar', languages: ['en', 'ur'] } }, { token: CAPTIONS }), makeEnv(), b);
		const { requestId, ...translation } = JSON.parse(b.apiCalls.find((c) => c.url.endsWith('/captions/translations'))!.body);
		assert.deepEqual(translation, { sourceLanguage: 'ar', languages: ['en', 'ur'] });
		assert.match(requestId, /^[0-9a-f-]{36}$/);
		const VERSION = 'cv_01KCJ0000000000000000000AA';
		await route(modernRequest('tools/call', { name: 'aun_upload_captions', arguments: { action: 'publish_version', video_id: 'v1', version_id: VERSION, base_version: 3 } }, { token: CAPTIONS }), makeEnv(), b);
		assert.deepEqual(JSON.parse(b.apiCalls.find((c) => c.url.endsWith(`/videos/v1/captions/versions/${VERSION}/publish`))!.body), { baseVersion: 3 });
		await route(modernRequest('tools/call', { name: 'aun_upload_captions', arguments: { action: 'delete_version', video_id: 'v1', version_id: VERSION } }, { token: CAPTIONS }), makeEnv(), b);
		assert.ok(b.apiCalls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/videos/v1/captions/versions/${VERSION}`)));
		await route(modernRequest('tools/call', { name: 'aun_manage_caption_titles', arguments: { action: 'bulk_preview', video_ids: ['v1', 'v2'] } }, { token: CAPTIONS }), makeEnv(), b);
		assert.deepEqual(JSON.parse(b.apiCalls.find((c) => c.url.endsWith('/bulk/caption-titles'))!.body), { channelId: 'ch_a', action: 'preview', ids: ['v1', 'v2'] });
	});
});

describe('group E: playlists, live, comments', () => {
	const LIVE = token({ scope: 'channels:read videos:read live:write comments:moderate playlists:write' });
	const KEY = 'sk_live_secret_1234';
	const liveApi = api(ONE_CHANNEL, (req, url) => {
		if (url.pathname === '/api/v1/live-streams/ls1/ingest')
			return Response.json({ success: true, result: { ingest: { protocol: 'rtmp', url: 'rtmps://ingest.example/live', streamKey: KEY, ffmpegExample: `ffmpeg -i in.mp4 -f flv rtmps://ingest.example/live/${KEY}` }, state: null } });
		if (url.pathname === '/api/v1/live-streams/ls1' && req.method === 'GET') return Response.json({ success: true, result: { stream: { id: 'ls1', title: 'Jumuah khutbah', status: 'live' } } });
		return null;
	});

	test('the stream key is masked unless reveal_secret is true', async () => {
		const b = fakeBackends(liveApi);
		const masked = (await (await route(modernRequest('tools/call', { name: 'aun_manage_live_streams', arguments: { action: 'ingest', stream_id: 'ls1' } }, { token: LIVE }), makeEnv(), b)).json()) as any;
		const text = JSON.stringify(masked.result);
		assert.ok(!text.includes(KEY), 'the key never appears');
		assert.equal(masked.result.structuredContent.ingest.streamKey, '••••1234');
		const shown = (await (await route(modernRequest('tools/call', { name: 'aun_manage_live_streams', arguments: { action: 'ingest', stream_id: 'ls1', reveal_secret: true } }, { token: LIVE }), makeEnv(), b)).json()) as any;
		assert.equal(shown.result.structuredContent.ingest.streamKey, KEY);
	});

	test('ending a stream, or deleting one that is live, is confirmed', async () => {
		const env = makeEnv();
		const b = fakeBackends(liveApi);
		for (const action of ['end', 'delete']) {
			const ask = (await (await route(legacyRequest('tools/call', { name: 'aun_manage_live_streams', arguments: { action, stream_id: 'ls1' } }, { token: LIVE }), env, b)).json()) as any;
			assert.equal(ask.result.structuredContent.status, 'confirmation_required', action);
			assert.match(ask.result.structuredContent.message, /Jumuah khutbah/);
		}
		assert.equal(b.apiCalls.filter((c) => c.method === 'DELETE' || c.url.endsWith('/end')).length, 0);
	});

	test('a reply goes out as the channel; reading a video’s comments needs only videos:read', async () => {
		const b = fakeBackends(api(ONE_CHANNEL));
		await route(modernRequest('tools/call', { name: 'aun_moderate_comments', arguments: { action: 'reply', video_id: 'v1', comment_id: 'c1', text: 'JazakAllah khair' } }, { token: LIVE }), makeEnv(), b);
		const reply = b.apiCalls.find((c) => c.method === 'POST' && c.url.endsWith('/api/v1/videos/v1/comments'))!;
		assert.equal(reply.headers.get('channelid'), 'ch_a');
		assert.deepEqual(JSON.parse(reply.body), { text: 'JazakAllah khair', parentCommentId: 'c1' });
		const READ = token({ scope: 'channels:read videos:read' });
		const read = await route(modernRequest('tools/call', { name: 'aun_moderate_comments', arguments: { action: 'video_comments', video_id: 'v1' } }, { token: READ }), makeEnv(), b);
		assert.equal(read.status, 200);
		const hold = await route(modernRequest('tools/call', { name: 'aun_moderate_comments', arguments: { action: 'hold', video_id: 'v1', comment_id: 'c1' } }, { token: READ }), makeEnv(), b);
		assert.equal(hold.status, 403);
	});

	test('an approval names the text that was read, one at a time and in bulk', async () => {
		const b = fakeBackends(api(ONE_CHANNEL));
		const call = (args: object) => route(modernRequest('tools/call', { name: 'aun_moderate_comments', arguments: args }, { token: LIVE }), makeEnv(), b);
		await call({ action: 'approve', video_id: 'v1', comment_id: 'c1', text_version: 'Read_1' });
		assert.ok(b.apiCalls.some((c) => c.method === 'POST' && c.url.endsWith('/videos/v1/comments/c1/approve?textVersion=Read_1')));
		await call({ action: 'bulk', bulk_action: 'approve', items: [{ kind: 'post', target_id: 'p1', comment_id: 'c1', text_version: 'Read_1' }, { kind: 'video', target_id: 'v1', comment_id: 'c2' }] });
		assert.deepEqual(JSON.parse(b.apiCalls.find((c) => c.url.endsWith('/comments/bulk'))!.body).items, [
			{ kind: 'post', targetId: 'p1', commentId: 'c1', textVersion: 'Read_1' },
			{ kind: 'video', targetId: 'v1', commentId: 'c2' },
		]);
	});

	test('one video is added directly; several go to the bulk route', async () => {
		const b = fakeBackends(api(ONE_CHANNEL));
		await route(modernRequest('tools/call', { name: 'aun_manage_playlists', arguments: { action: 'add_videos', playlist_id: 'pl1', video_ids: ['v1'] } }, { token: LIVE }), makeEnv(), b);
		await route(modernRequest('tools/call', { name: 'aun_manage_playlists', arguments: { action: 'add_videos', playlist_id: 'pl1', video_ids: ['v1', 'v2'] } }, { token: LIVE }), makeEnv(), b);
		assert.deepEqual(JSON.parse(b.apiCalls.find((c) => c.url.endsWith('/playlists/pl1/videos'))!.body), { videoId: 'v1' });
		assert.deepEqual(JSON.parse(b.apiCalls.find((c) => c.url.endsWith('/playlists/pl1/videos/bulk'))!.body), { videoIds: ['v1', 'v2'] });
	});
});

describe('group E part 2: community, analytics, import, social, sites', () => {
	const E2 = token({ scope: 'channels:read social:write analytics:read import:write sites:write' });
	const GOOGLE = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=s3cret';
	const SECRET = 'whsec_abcdefghijklmnop9876';
	const e2Api = api(ONE_CHANNEL, (req, url) => {
		if (url.pathname === '/api/v1/youtube-import/oauth/start') return Response.json({ success: true, url: GOOGLE });
		if (url.pathname === '/api/v1/social/channel/ch_a/webhooks' && req.method === 'POST') return Response.json({ webhook: { id: 'wh1', url: 'https://hooks.example.org/in', events: ['video.published'], enabled: true }, secret: SECRET }, { status: 201 });
		if (url.pathname === '/api/v1/social/channel/ch_a/webhooks/wh1/secret') return Response.json({ secret: SECRET });
		if (url.pathname === '/api/v1/social/channel/ch_a') return Response.json({ accounts: [], webhooks: [{ id: 'wh1', url: 'https://hooks.example.org/in', events: ['video.published'], enabled: true }] });
		if (url.pathname === '/api/v1/sites/channel/ch_a/pages/pg1' && req.method === 'PUT') {
			return req.headers.get('if-match') === 'v2' ? Response.json({ page: { id: 'pg1' }, etag: 'v3' }) : Response.json({ error: 'changed_elsewhere' }, { status: 412 });
		}
		if (url.pathname.startsWith('/api/v1/channels/ch_a/analytics/top-content')) return Response.json({ success: true, result: { items: [], cursor: null } });
		return null;
	});
	const call = (args: Record<string, unknown>, name: string, env = makeEnv(), b = fakeBackends(e2Api), meta?: Record<string, unknown>) =>
		route(modernRequest('tools/call', { name, arguments: args }, { token: E2, ...(meta ? { meta } : {}) }), env, b).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

	test('YouTube connect hands back the one-use relay, never Google’s link; GET shows where it goes, POST uses it up', async () => {
		const env = makeEnv();
		const { body } = await call({ action: 'connect' }, 'aun_manage_youtube_import', env);
		const out = body.result.structuredContent;
		assert.equal(out.status, 'open_link');
		const shown = JSON.stringify(body.result);
		assert.ok(!shown.includes(GOOGLE) && !shown.includes('s3cret'), 'the raw authorize link stays on the server');
		const relay = new URL(out.url);
		assert.equal(relay.origin + relay.pathname, 'https://mcp.qa.alummahnow.net/connect');
		const { page, cookie } = await openRelay(route, env, relay.toString(), 'usr_1', { 'Accept-Language': 'ar' });
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.match(html, /accounts\.google\.com/);
		assert.match(html, /dir="ltr"/, 'the page is in the language of the person who asked (en here)');
		const form = new FormData();
		form.set('e', relay.searchParams.get('e')!);
		const go = await route(new Request('https://mcp.qa.alummahnow.net/connect', { method: 'POST', body: form, headers: { Cookie: cookie } }), env);
		assert.equal(go.status, 303);
		assert.equal(go.headers.get('location'), GOOGLE);
		const again = await route(new Request('https://mcp.qa.alummahnow.net/connect', { method: 'POST', body: form, headers: { Cookie: cookie } }), env);
		assert.equal(again.status, 410);
		assert.equal((await route(new Request('https://mcp.qa.alummahnow.net/connect?e=nope'), env)).status, 410);
	});

	test('a client that takes URL elicitation is asked to open the relay; the answer completes without starting again', async () => {
		const env = makeEnv();
		const b = fakeBackends(e2Api);
		const meta = { ...MODERN_META, 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } } };
		const first = await call({ action: 'connect' }, 'aun_manage_youtube_import', env, b, meta);
		assert.equal(first.body.result.resultType, 'input_required');
		const ask = first.body.result.inputRequests['url:youtube'];
		assert.equal(ask.params.mode, 'url');
		assert.match(ask.params.url, /^https:\/\/mcp\.qa\.alummahnow\.net\/connect\?e=/);
		const done = await route(
			modernRequest('tools/call', { name: 'aun_manage_youtube_import', arguments: { action: 'connect' }, inputResponses: { 'url:youtube': { action: 'accept' } }, requestState: first.body.result.requestState }, { token: E2, meta }),
			env,
			b,
		);
		assert.equal(((await done.json()) as any).result.structuredContent.status, 'opened');
		assert.equal(b.apiCalls.filter((c) => c.url.endsWith('/youtube-import/oauth/start')).length, 1, 'the answer does not start Google’s sign-in again');
	});

	test('webhook secrets are masked unless reveal_secret; a new secret is confirmed first', async () => {
		const created = (await call({ action: 'create_webhook', url: 'https://hooks.example.org/in', events: ['video.published'] }, 'aun_manage_social')).body.result;
		assert.ok(!JSON.stringify(created).includes(SECRET));
		assert.equal(created.structuredContent.secret, 'whsec_••••9876');
		const shown = (await call({ action: 'create_webhook', url: 'https://hooks.example.org/in', events: ['video.published'], reveal_secret: true }, 'aun_manage_social')).body.result;
		assert.equal(shown.structuredContent.secret, SECRET);
		const b = fakeBackends(e2Api);
		const legacy = await route(legacyRequest('tools/call', { name: 'aun_manage_social', arguments: { action: 'rotate_secret', webhook_id: 'wh1' } }, { token: E2 }), makeEnv(), b);
		const ask = ((await legacy.json()) as any).result.structuredContent;
		assert.equal(ask.status, 'confirmation_required');
		assert.match(ask.message, /hooks\.example\.org/);
		assert.equal(b.apiCalls.filter((c) => c.url.endsWith('/secret')).length, 0);
	});

	test('site pages change only at the etag read: If-Match is sent, a stale one says to read again, none is refused', async () => {
		const b = fakeBackends(e2Api);
		const ok = await call({ action: 'page_update', page_id: 'pg1', etag: 'v2', page: { status: 'published' } }, 'aun_manage_scholar_site', makeEnv(), b);
		assert.equal(ok.body.result.structuredContent.etag, 'v3');
		assert.equal(b.apiCalls.find((c) => c.method === 'PUT')!.headers.get('if-match'), 'v2');
		const stale = await call({ action: 'page_update', page_id: 'pg1', etag: 'v1', page: { status: 'published' } }, 'aun_manage_scholar_site');
		assert.equal(stale.body.result.structuredContent.error.code, 'changed_elsewhere');
		const none = await call({ action: 'page_update', page_id: 'pg1', page: { status: 'published' } }, 'aun_manage_scholar_site');
		assert.equal(none.body.result.structuredContent.error.code, 'invalid_arguments');
	});

	test('analytics reads with analytics:read only; top content keeps its sort', async () => {
		const b = fakeBackends(e2Api);
		await call({ report: 'top_content', sort: 'watchTime', date_from: '2026-11-01' }, 'aun_get_analytics', makeEnv(), b);
		const hit = new URL(b.apiCalls.find((c) => c.url.includes('top-content'))!.url);
		assert.equal(hit.searchParams.get('sort'), 'watchTime');
		assert.equal(hit.searchParams.get('dateFrom'), '2026-11-01');
		const NO = token({ scope: 'channels:read' });
		const refused = await route(modernRequest('tools/call', { name: 'aun_get_analytics', arguments: { report: 'summary' } }, { token: NO }), makeEnv(), b);
		assert.equal(refused.status, 403);
	});

	test('community uploads read the live admin limits (#1430) and name them when a link is refused', async () => {
		const limited = api(ONE_CHANNEL, (_req, url) => (url.pathname === '/api/community/upload-limits' ? Response.json({ success: true, result: { imageMb: 7, gifMb: 12 } }) : null));
		const b = fakeBackends(limited);
		const res = await call({ action: 'upload_gif', gif_url: 'http://cdn.example.com/a.gif' }, 'aun_manage_community', makeEnv(), b);
		assert.ok(b.apiCalls.some((c) => c.method === 'GET' && new URL(c.url).pathname === '/api/community/upload-limits'));
		assert.match(JSON.stringify(res.body), /7 MB at most; a GIF post 12 MB/);
		assert.equal(b.apiCalls.filter((c) => c.method === 'POST').length, 0);
		const down = fakeBackends(api(ONE_CHANNEL, (_req, url) => (url.pathname === '/api/community/upload-limits' ? new Response('', { status: 503 }) : null)));
		const fallback = await call({ action: 'upload_images', image_urls: ['http://cdn.example.com/a.png'] }, 'aun_manage_community', makeEnv(), down);
		assert.match(JSON.stringify(fallback.body), /25 MB at most; a GIF post 25 MB/);
	});

	test('deleting a community post is confirmed; a new post acts as the channel', async () => {
		const b = fakeBackends(e2Api);
		const del = await route(legacyRequest('tools/call', { name: 'aun_manage_community', arguments: { action: 'delete', post_id: 'p1' } }, { token: E2 }), makeEnv(), b);
		assert.equal(((await del.json()) as any).result.structuredContent.status, 'confirmation_required');
		await call({ action: 'create', type: 'text', content: 'Ramadan timetable', locale: 'en' }, 'aun_manage_community', makeEnv(), b);
		const post = b.apiCalls.find((c) => c.method === 'POST' && c.url.endsWith('/community/channels/ch_a/posts'))!;
		assert.equal(post.headers.get('channelid'), 'ch_a');
		assert.deepEqual(JSON.parse(post.body), { content: 'Ramadan timetable', locale: 'en', type: 'text' });
		assert.equal(b.apiCalls.filter((c) => c.method === 'DELETE').length, 0);
	});

	test('a community post is for everyone or subscribers; members is refused before the API', async () => {
		const b = fakeBackends(e2Api);
		await call({ action: 'create', type: 'text', content: 'Hello', visibility: 'members' }, 'aun_manage_community', makeEnv(), b);
		assert.equal(b.apiCalls.filter((c) => c.method === 'POST').length, 0);
		await call({ action: 'create', type: 'text', content: 'Hello', visibility: 'subscribers' }, 'aun_manage_community', makeEnv(), b);
		assert.equal(JSON.parse(b.apiCalls.find((c) => c.method === 'POST')!.body).visibility, 'subscribers');
	});
});
