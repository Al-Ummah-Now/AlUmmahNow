/**
 * AUN-AGENTS §6.3: URL pulls. The link checks (public HTTPS by name and address, size, format),
 * the queued steps, retries and dead letters, and the admin's list (never the link).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { isPrivateAddress, preflightPull, sniffVideo } from '../src/lib/agents/pull-preflight';
import {
	createPullJob,
	erasePullJobs,
	handlePullBatch,
	handlePullDeadLetters,
	isPullDeadLetterQueue,
	isPullQueue,
	listPullJobs,
	pullFailureOf,
	pullRetryDelay,
	readPullJob,
	runPullStep,
	type PullDeps,
} from '../src/lib/agents/pull';

const MP4 = Uint8Array.from([0, 0, 0, 0x18, ...Buffer.from('ftypisom'), 0, 0, 2, 0]);
const PUBLIC = async () => ['93.184.216.34'];

function filled(head: Uint8Array, size = 1024) {
	const out = new Uint8Array(size);
	out.set(head);
	return out;
}

/** A link server: path → answer */
function server(routes: Record<string, () => Response>) {
	const calls: string[] = [];
	const f = (async (input: RequestInfo | URL) => {
		const url = String(input);
		calls.push(url);
		const route = routes[url];
		return route ? route() : new Response('nope', { status: 404 });
	}) as typeof fetch;
	return { f, calls };
}

const partial = (bytes: Uint8Array, total: number) =>
	new Response(bytes, { status: 206, headers: { 'Content-Range': `bytes 0-${bytes.length - 1}/${total}`, 'Content-Type': 'video/mp4' } });

describe('pull link checks', () => {
	it('knows the video formats we take by their first bytes', () => {
		assert.equal(sniffVideo(MP4), 'video/mp4');
		assert.equal(sniffVideo(Uint8Array.from([0, 0, 0, 0x14, ...Buffer.from('ftypqt  ')])), 'video/quicktime');
		assert.equal(sniffVideo(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.from('....webm')])), 'video/webm');
		assert.equal(sniffVideo(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.from('matroska')])), 'video/x-matroska');
		assert.equal(sniffVideo(Uint8Array.from([...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('AVI ')])), 'video/x-msvideo');
		assert.equal(sniffVideo(Uint8Array.from([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])), 'video/x-ms-wmv');
		assert.equal(sniffVideo(Uint8Array.from(Buffer.from('FLV\x01'))), 'video/x-flv');
		assert.equal(sniffVideo(Uint8Array.from(Buffer.from('<!doctype html>'))), null);
		assert.equal(sniffVideo(Uint8Array.from([0xff, 0xd8, 0xff])), null);
	});

	it('treats private, loopback and reserved addresses as private', () => {
		for (const a of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fc00::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:a00:1', '::ffff:7f00:1', '0:0:0:0:0:ffff:c0a8:0101', '::10.0.0.1', '2002:a00:1::', '2001:0:1::1', '2001:0db8::1', '3fff::1', '3fff:fff::1', '64:ff9b::a00:1', 'fec0::1', 'febf::1', 'ff02::1', '0:0:0:0:0:0:0:1', '1::2::3', '2606:4700', '2606:zz::1', '::ffff:10.0.0.999', 'not-an-ip']) {
			assert.equal(isPrivateAddress(a), true, a);
		}
		for (const a of ['93.184.216.34', '2606:4700::6810:84e5', '2A00:1450:4009:0:0:0:0:200e', '::ffff:8.8.8.8', '::ffff:808:808', '8.8.8.8']) assert.equal(isPrivateAddress(a), false, a);
	});

	it('accepts a public HTTPS video with a known size', async () => {
		const { f } = server({ 'https://files.example.com/a.mp4': () => partial(filled(MP4), 50_000_000) });
		assert.deepEqual(await preflightPull('https://files.example.com/a.mp4', { fetch: f, resolve: PUBLIC }), {
			ok: true,
			url: 'https://files.example.com/a.mp4',
			bytes: 50_000_000,
			mimeType: 'video/mp4',
		});
	});

	it('refuses plain HTTP, IP literals, internal names and names that point inside', async () => {
		const { f, calls } = server({});
		assert.deepEqual(await preflightPull('http://files.example.com/a.mp4', { fetch: f, resolve: PUBLIC }), { ok: false, problem: 'invalid_url' });
		assert.deepEqual(await preflightPull('not a url', { fetch: f, resolve: PUBLIC }), { ok: false, problem: 'invalid_url' });
		assert.deepEqual(await preflightPull(`https://example.com/${'a'.repeat(2100)}`, { fetch: f, resolve: PUBLIC }), { ok: false, problem: 'invalid_url' });
		assert.deepEqual(await preflightPull('https://93.184.216.34/a.mp4', { fetch: f, resolve: PUBLIC }), { ok: false, problem: 'pull_source_unreachable' });
		assert.deepEqual(await preflightPull('https://metadata.internal/a.mp4', { fetch: f, resolve: PUBLIC }), { ok: false, problem: 'pull_source_unreachable' });
		assert.deepEqual(await preflightPull('https://user:pw@files.example.com/a.mp4', { fetch: f, resolve: PUBLIC }), { ok: false, problem: 'pull_source_unreachable' });
		assert.deepEqual(await preflightPull('https://rebind.example.com/a.mp4', { fetch: f, resolve: async () => ['93.184.216.34', '10.0.0.5'] }), { ok: false, problem: 'pull_source_unreachable' });
		assert.deepEqual(await preflightPull('https://nxdomain.example.com/a.mp4', { fetch: f, resolve: async () => [] }), { ok: false, problem: 'pull_source_unreachable' });
		// Nothing was fetched for any of them
		assert.deepEqual(calls, []);
	});

	it('checks every redirect, and gives up after three', async () => {
		const redirect = (to: string) => () => new Response(null, { status: 302, headers: { location: to } });
		const inside = server({ 'https://a.example.com/v': redirect('https://inside.example.com/v') });
		const resolveInside = async (host: string) => (host === 'inside.example.com' ? ['192.168.0.10'] : ['93.184.216.34']);
		assert.deepEqual(await preflightPull('https://a.example.com/v', { fetch: inside.f, resolve: resolveInside }), { ok: false, problem: 'pull_source_unreachable' });
		assert.deepEqual(inside.calls, ['https://a.example.com/v']);
		const loop = server({
			'https://a.example.com/1': redirect('/2'),
			'https://a.example.com/2': redirect('/3'),
			'https://a.example.com/3': redirect('/4'),
			'https://a.example.com/4': redirect('/5'),
		});
		assert.deepEqual(await preflightPull('https://a.example.com/1', { fetch: loop.f, resolve: PUBLIC }), { ok: false, problem: 'pull_source_unreachable' });
		const ok = server({ 'https://a.example.com/1': redirect('https://cdn.example.com/v.mp4'), 'https://cdn.example.com/v.mp4': () => partial(filled(MP4), 1000) });
		const result = await preflightPull('https://a.example.com/1', { fetch: ok.f, resolve: PUBLIC });
		assert.equal(result.ok && result.url, 'https://cdn.example.com/v.mp4');
	});

	it('names what is wrong with the file', async () => {
		const html = new TextEncoder().encode('<!doctype html><html>');
		const { f } = server({
			'https://x.example.com/gone': () => new Response(null, { status: 410 }),
			'https://x.example.com/page': () => partial(filled(html), 5000),
			'https://x.example.com/huge': () => partial(filled(MP4), 3 * 1024 ** 3),
			'https://x.example.com/nosize': () => new Response(MP4, { status: 200 }),
			'https://x.example.com/whole': () => new Response(filled(MP4, 2048), { status: 200, headers: { 'Content-Length': '2048' } }),
			'https://x.example.com/broken': () => new Response(null, { status: 502 }),
		});
		const check = (path: string) => preflightPull(`https://x.example.com/${path}`, { fetch: f, resolve: PUBLIC });
		assert.deepEqual(await check('missing'), { ok: false, problem: 'pull_source_404' });
		assert.deepEqual(await check('gone'), { ok: false, problem: 'pull_source_404' });
		assert.deepEqual(await check('page'), { ok: false, problem: 'pull_source_bad_format' });
		assert.deepEqual(await check('huge'), { ok: false, problem: 'pull_source_too_large' });
		assert.deepEqual(await check('nosize'), { ok: false, problem: 'pull_source_bad_format' });
		assert.equal((await check('whole')).ok, true);
		assert.deepEqual(await check('broken'), { ok: false, problem: 'pull_source_unreachable' });
	});

	it('times out a slow server', async () => {
		const f = ((_: RequestInfo | URL, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch;
		assert.deepEqual(await preflightPull('https://slow.example.com/a.mp4', { fetch: f, resolve: PUBLIC, timeoutMs: 30 }), { ok: false, problem: 'pull_timeout' });
	});
});

function pullEnv(record: Record<string, unknown> | null = videoFixture({ id: 'vid1', uploadStatus: 'initiated', userId: 'u1' })) {
	const d1 = new SqliteD1();
	const queue = new MemoryQueue();
	const sent: Array<{ body: unknown; delaySeconds?: number }> = [];
	const env = {
		SEARCH_DB: d1 as unknown as D1Database,
		videos: new MemoryBucket(record ? { vid1: record } : {}),
		queue,
		'bunny-stream-key': 'k',
		bunny_stream_library_id: '1',
		VIDEO_INGEST_PULL_QUEUE: { send: async (body: unknown, options?: { delaySeconds?: number }) => void sent.push({ body, delaySeconds: options?.delaySeconds }) },
	};
	return { env: env as never, d1, sent, queue };
}

function message(body: unknown, attempts = 1) {
	const state = { acked: false, retried: null as null | { delaySeconds?: number } };
	return {
		state,
		msg: { body, attempts, ack: () => void (state.acked = true), retry: (o?: { delaySeconds?: number }) => void (state.retried = o ?? {}) },
	};
}

const batchOf = (queue: string, ...msgs: unknown[]) => ({ queue, messages: msgs }) as unknown as MessageBatch<unknown>;

describe('pull jobs', () => {
	it('copies in steps, queues the next one, and finishes the upload', async () => {
		const { env, sent } = pullEnv();
		await createPullJob(env, { videoId: 'vid1', userId: 'u1', channelId: 'c1', clientId: 'aun-cli', url: 'https://files.example.com/a.mp4', bytes: 300 });
		let stored = 0;
		const finished: string[] = [];
		const deps: PullDeps = {
			resolve: PUBLIC,
			storedBytes: async () => stored,
			copy: async (_env, input) => {
				stored = Math.min(input.bytes, input.offset + 200);
				return stored < input.bytes ? { status: 'continue', stored } : { status: 'stored' };
			},
			finish: async (_env, _record, input) => void finished.push(input.videoId),
		};
		const first = message({ kind: 'video_pull', videoId: 'vid1' });
		await handlePullBatch(batchOf('al-ummah-now-video-pull-qa', first.msg), env, deps);
		assert.equal(first.state.acked, true);
		assert.deepEqual(sent, [{ body: { kind: 'video_pull', videoId: 'vid1' }, delaySeconds: undefined }]);
		assert.equal((await readPullJob(env, 'vid1'))?.stored, 200);
		assert.equal((await readPullJob(env, 'vid1'))?.status, 'pulling');
		const second = message({ kind: 'video_pull', videoId: 'vid1' });
		await handlePullBatch(batchOf('al-ummah-now-video-pull-qa', second.msg), env, deps);
		assert.deepEqual(finished, ['vid1']);
		const done = await readPullJob(env, 'vid1');
		assert.equal(done?.status, 'done');
		assert.equal(done?.sourceUrl, null, 'the link is not kept');
		assert.equal(done?.sourceHost, 'files.example.com');
		// A message for a finished pull does nothing
		const again = message({ kind: 'video_pull', videoId: 'vid1' });
		await handlePullBatch(batchOf('al-ummah-now-video-pull-qa', again.msg), env, deps);
		assert.equal(again.state.acked, true);
		assert.equal(finished.length, 1);
	});

	it('retries a failed step with backoff, then the dead letter flags the upload failed', async () => {
		const { env, queue } = pullEnv();
		await createPullJob(env, { videoId: 'vid1', userId: 'u1', channelId: 'c1', url: 'https://files.example.com/a.mp4', bytes: 300 });
		const deps: PullDeps = {
			resolve: PUBLIC,
			storedBytes: async () => 0,
			copy: async () => {
				throw new Error('The video server did not answer in time');
			},
		};
		const step = message({ kind: 'video_pull', videoId: 'vid1' }, 2);
		await handlePullBatch(batchOf('al-ummah-now-video-pull', step.msg), env, deps);
		assert.equal(step.state.acked, false);
		assert.deepEqual(step.state.retried, { delaySeconds: 120 });
		const job = await readPullJob(env, 'vid1');
		assert.equal(job?.errorCode, 'pull_timeout');
		assert.equal(job?.attempts, 2);
		const dead = message({ kind: 'video_pull', videoId: 'vid1' });
		await handlePullDeadLetters(batchOf('al-ummah-now-video-pull-dlq', dead.msg), env);
		assert.equal(dead.state.acked, true);
		const failed = await readPullJob(env, 'vid1');
		assert.equal(failed?.status, 'failed');
		assert.equal(failed?.errorCode, 'pull_timeout');
		assert.equal(failed?.sourceUrl, null);
		const video = JSON.parse((env as { videos: MemoryBucket }).videos.store.get('vid1') as string);
		assert.equal(video.uploadStatus, 'failed');
		// The uploader is told (one upload-failed event)
		assert.equal(queue.messages.length, 1);
		assert.ok(JSON.stringify(queue.messages[0]).includes('vid1'));
	});

	it('fails at once when the link is gone, and when the video was deleted', async () => {
		const { env } = pullEnv();
		await createPullJob(env, { videoId: 'vid1', userId: 'u1', channelId: 'c1', url: 'https://files.example.com/a.mp4', bytes: 300 });
		const outcome = await runPullStep(env, 'vid1', { resolve: PUBLIC, storedBytes: async () => 0, copy: async () => ({ status: 'gone', httpStatus: 404 }) });
		assert.deepEqual(outcome, { status: 'failed', code: 'pull_source_404' });
		const deleted = pullEnv(videoFixture({ id: 'vid1', uploadStatus: 'initiated', isDeleted: true }));
		await createPullJob(deleted.env, { videoId: 'vid1', userId: 'u1', channelId: 'c1', url: 'https://files.example.com/a.mp4', bytes: 300 });
		assert.deepEqual(await runPullStep(deleted.env, 'vid1', {}), { status: 'failed', code: 'media_unavailable' });
	});

	it('restarts a failed pull of the same video when it is asked for again', async () => {
		const { env } = pullEnv();
		await createPullJob(env, { videoId: 'vid1', userId: 'u1', channelId: 'c1', url: 'https://files.example.com/a.mp4', bytes: 300 });
		await runPullStep(env, 'vid1', { resolve: PUBLIC, storedBytes: async () => 0, copy: async () => ({ status: 'gone', httpStatus: 404 }) });
		const again = await createPullJob(env, { videoId: 'vid1', userId: 'u1', channelId: 'c1', url: 'https://files.example.com/b.mp4', bytes: 400 });
		assert.equal(again.status, 'queued');
		assert.equal(again.sourceUrl, 'https://files.example.com/b.mp4');
		assert.equal(again.errorCode, null);
		assert.equal(again.stored, 0);
	});

	it('lists pulls for the admin without the link, and goes with an erased account', async () => {
		const { env, d1 } = pullEnv();
		await createPullJob(env, { videoId: 'vid1', userId: 'u1', channelId: 'c1', url: 'https://files.example.com/a.mp4?token=secret', bytes: 300 });
		const listed = await listPullJobs(env, {});
		assert.equal(listed.length, 1);
		assert.equal('sourceUrl' in listed[0]!, false);
		assert.ok(!JSON.stringify(listed).includes('secret'));
		assert.equal((await listPullJobs(env, { status: 'failed' })).length, 0);
		assert.equal((await listPullJobs(env, { videoId: 'vid1' })).length, 1);
		assert.equal(await erasePullJobs(d1 as unknown as D1Database, 'u1'), 1);
		assert.equal(d1.count('video_pull_jobs'), 0);
	});

	it('maps step errors, backs off, and knows its queues', () => {
		assert.equal(pullFailureOf(new Error('The video stopped arriving')), 'pull_timeout');
		assert.equal(pullFailureOf(new Error('The video could not be read (503)')), 'pull_source_unreachable');
		assert.deepEqual([1, 2, 3, 4].map(pullRetryDelay), [30, 120, 480, 480]);
		assert.equal(isPullQueue('al-ummah-now-video-pull'), true);
		assert.equal(isPullQueue('al-ummah-now-video-pull-stage'), true);
		assert.equal(isPullQueue('al-ummah-now-video-pull-dlq-stage'), false);
		assert.equal(isPullDeadLetterQueue('al-ummah-now-video-pull-dlq-qa'), true);
	});
});

describe('pull visibility when left out (AGT-D7)', () => {
	it('takes the channel default template, else the account default, else nothing', async () => {
		const { defaultUploadVisibility } = await import('../src/lib/agents/upload-defaults');
		const template = (id: string, visibility: string | undefined, extra: Record<string, unknown> = {}) => ({ id, userId: 'u1', name: id, isDefault: false, isActive: true, template: visibility ? { visibility } : {}, ...extra });
		const bucket = new MemoryBucket({
			'_default/u1/c1': { defaultTemplateId: 't-channel', updatedAt: 'x' },
			'u1/c1/t-channel': template('t-channel', 'unlisted', { channelId: 'c1' }),
			// The account scope from before the pointers: the flagged template
			'u1/t-account': template('t-account', 'private', { isDefault: true }),
			'u1/t-other': template('t-other', 'public'),
		});
		const r2 = bucket as unknown as R2Bucket;
		assert.equal(await defaultUploadVisibility(r2, 'u1', 'c1'), 'unlisted');
		assert.equal(await defaultUploadVisibility(r2, 'u1', 'c2'), 'private', 'no channel default: the account one');
		assert.equal(await defaultUploadVisibility(r2, 'u1', 'u1'), 'private');
		assert.equal(await defaultUploadVisibility(r2, 'u2', 'c1'), undefined, 'another person’s templates never apply');
		assert.equal(await defaultUploadVisibility(undefined, 'u1', 'c1'), undefined);
		// A pointer to "no default" stops there; an inactive default gives nothing
		const cleared = new MemoryBucket({ '_default/u1/_user': { defaultTemplateId: null, updatedAt: 'x' }, 'u1/t-account': template('t-account', 'private', { isDefault: true }) });
		assert.equal(await defaultUploadVisibility(cleared as unknown as R2Bucket, 'u1', null), undefined);
		const inactive = new MemoryBucket({ 'u1/t-account': template('t-account', 'private', { isDefault: true, isActive: false }) });
		assert.equal(await defaultUploadVisibility(inactive as unknown as R2Bucket, 'u1', null), undefined);
	});
});
