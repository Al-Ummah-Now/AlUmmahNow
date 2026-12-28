import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CHAPTER_TITLE_MAX } from '@al-ummah/shared-types';
import { writeConfig } from '../src/config';
import { parseChapters, parseTime } from '../src/commands/content';
import { main } from '../src/main';
import { accountFor, openStore } from '../src/store/index';
import { fakeIo, json, jwt, tempDir, type FakeIo, type Route } from './helpers';

const CHANNELS = [{ id: 'ch1', userId: 'u1', name: 'First', handle: 'first', isMain: true, role: 'owner', capabilities: [] }];
const SCOPE = 'videos:read videos:write videos:publish videos:delete channels:read';

async function signedIn(route: Route, extra: Parameters<typeof fakeIo>[0] = {}): Promise<FakeIo> {
	const io = fakeIo({ fetch: route, ...extra });
	const store = await openStore(io);
	await store.set(
		accountFor('default', 'api'),
		JSON.stringify({
			v: 1,
			env: 'qa',
			resource: 'https://videos.api.qa.alummahnow.net',
			access_token: jwt({ properties: { id: 'u1', email: 'a@example.com' }, scope: SCOPE }),
			refresh_token: 'refresh-secret',
			expires_at: Date.now() + 3_600_000,
			scope: SCOPE,
			user: { id: 'u1', email: 'a@example.com' },
		}),
	);
	await writeConfig(io, { version: 1, profiles: { default: { env: 'qa' } } });
	return io;
}

interface Seen {
	method: string;
	path: string;
	search: string;
	headers: Headers;
	body: string;
}

function backend(handlers: Record<string, (req: Request, seen: Seen) => Response | Promise<Response>> = {}) {
	const calls: Seen[] = [];
	const route: Route = async (req) => {
		const u = new URL(req.url);
		const seen = { method: req.method, path: u.pathname, search: u.search, headers: req.headers, body: req.body ? await req.clone().text() : '' };
		calls.push(seen);
		const key = `${req.method} ${u.pathname}`;
		if (handlers[key]) return handlers[key](req, seen);
		if (key === 'GET /api/v1/channels/access') return json({ success: true, data: CHANNELS });
		if (key === 'GET /api/v1/videos/v1') return json({ id: 'v1', title: 'Tafsir 1', isPublic: false, duration: 125 });
		return json({ success: true });
	};
	return { route, calls, find: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path) };
}

const run = (io: FakeIo, ...argv: string[]) => main(argv, () => io);

describe('time and chapter text', () => {
	it('reads seconds, m:ss and h:mm:ss', () => {
		assert.equal(parseTime('90'), 90);
		assert.equal(parseTime('1:30'), 90);
		assert.equal(parseTime('1:02:03'), 3723);
		assert.equal(parseTime('ab'), null);
	});

	it('one chapter per line; comments and blanks skipped; the bad line is named', () => {
		assert.deepEqual(parseChapters('# chapters\n0:00 Opening\n\n1:30 Part two\n'), [
			{ start: 0, title: 'Opening' },
			{ start: 90, title: 'Part two' },
		]);
		assert.deepEqual(parseChapters('0:00 Opening\nnot a time'), { badLine: 2 });
	});

	it('a long chapter title is kept whole; one over the cap names its line, never cut', () => {
		const title = 'x'.repeat(CHAPTER_TITLE_MAX);
		assert.deepEqual(parseChapters(`0:00 ${title}`), [{ start: 0, title }]);
		assert.deepEqual(parseChapters(`0:00 Opening\n1:30 ${title}x`), { badLine: 2, tooLong: true });
	});
});

describe('aun videos (group C)', () => {
	it('making a private video public is confirmed: exit 2 without --yes, then it goes through', async () => {
		const b = backend();
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'videos', 'update', 'v1', '--visibility', 'public'), 2);
		assert.match(io.stderr.join('\n'), /Publish “Tafsir 1”.*\n.*--yes/);
		assert.equal(b.find('PUT', '/api/v1/videos/v1').length, 0);
		assert.equal(await run(io, 'videos', 'update', 'v1', '--visibility', 'public', '--yes'), 0);
		assert.deepEqual(JSON.parse(b.find('PUT', '/api/v1/videos/v1')[0]!.body), { visibility: 'public' });
	});

	it('other edits need no confirmation; tags split on commas; reciter goes to its own route', async () => {
		const b = backend();
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'videos', 'update', 'v1', '--title', 'New', '--tags', 'a, b', '--category', 'none', '--reciter-ar', 'القارئ', '--riwayah', 'Hafs'), 0);
		assert.deepEqual(JSON.parse(b.find('PUT', '/api/v1/videos/v1')[0]!.body), { title: 'New', category: null, tags: ['a', 'b'] });
		assert.deepEqual(JSON.parse(b.find('PUT', '/api/v1/videos/v1/recitation-metadata')[0]!.body), { reciter: { nameLocalized: { ar: 'القارئ' }, riwayah: 'Hafs' } });
	});

	it('chapters from a file run to the next start and the last to the video’s end', async () => {
		const b = backend();
		const io = await signedIn(b.route);
		const file = join(tempDir(), 'chapters.txt');
		writeFileSync(file, '1:00 Two\n0:00 One\n');
		assert.equal(await run(io, 'videos', 'chapters', 'set', 'v1', '--file', file), 0);
		const sent = JSON.parse(b.find('PUT', '/api/v1/videos/v1/chapters')[0]!.body).chapters;
		assert.deepEqual(sent.map((c: { startTime: number; endTime: number; title: string }) => [c.startTime, c.endTime, c.title]), [[0, 60, 'One'], [60, 125, 'Two']]);
	});

	it('one video to Trash without a question; several only with --yes', async () => {
		const b = backend();
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'videos', 'delete', 'v1'), 0);
		assert.equal(b.find('DELETE', '/api/v1/videos/v1')[0]!.headers.get('channelId'), 'ch1');
		assert.equal(await run(io, 'videos', 'bulk', 'delete', '--ids', 'v1,v2'), 2);
		assert.match(io.stderr.join('\n'), /Move 2 videos to Trash/);
		assert.equal(b.find('POST', '/api/v1/videos/bulk-delete').length, 0);
		assert.equal(await run(io, 'videos', 'bulk', 'delete', '--ids', 'v1,v2', '--yes'), 0);
		assert.deepEqual(JSON.parse(b.find('POST', '/api/v1/videos/bulk-delete')[0]!.body), { videoIds: ['v1', 'v2'] });
	});

	it('publish asks first; schedule creates, then changes an existing schedule', async () => {
		const b = backend({ 'GET /api/v1/videos/v2/schedule': () => json({ success: true, result: { status: 'scheduled' } }) });
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'videos', 'publish', 'v1'), 2);
		assert.equal(await run(io, 'videos', 'publish', 'v1', '--yes'), 0);
		assert.equal(b.find('POST', '/api/v1/videos/v1/publish-now').length, 1);
		assert.equal(await run(io, 'videos', 'schedule', 'v1', '--at', '2026-12-10T09:00:00+03:00', '--timezone', 'Asia/Riyadh'), 0);
		assert.deepEqual(JSON.parse(b.find('POST', '/api/v1/videos/v1/schedule')[0]!.body), { scheduledPublishDate: '2026-12-10T09:00:00+03:00', timezone: 'Asia/Riyadh' });
		assert.equal(await run(io, 'videos', 'schedule', 'v2', '--at', '2026-12-11T09:00:00Z', '--timezone', 'UTC'), 0);
		assert.equal(b.find('PATCH', '/api/v1/videos/v2/schedule').length, 1);
		assert.equal(await run(io, 'videos', 'schedule', 'v1', '--at', 'tomorrow'), 2);
	});

	it('an audio file goes up in chunks, resumes from the stored offset, then completes', async () => {
		let first = true;
		const b = backend({
			'POST /api/v1/videos/v1/audio-tracks': () => json({ success: true, track: { id: 't1' } }, 201),
			'PUT /api/videos/v1/audio-tracks/t1/upload': (_req, seen) => {
				if (first) {
					first = false;
					return json({ success: false, error: 'offset_mismatch', offset: 0 }, 409, { 'Upload-Offset': '0' });
				}
				return json({ success: true, data: { offset: Number(new URLSearchParams(seen.search).get('offset')) + seen.body.length } });
			},
		});
		const io = await signedIn(b.route);
		const file = join(tempDir(), 'dub.mp3');
		writeFileSync(file, 'ID3 audio bytes');
		assert.equal(await run(io, 'videos', 'audio', 'add', 'v1', file, '--language', 'en'), 0);
		const created = JSON.parse(b.find('POST', '/api/v1/videos/v1/audio-tracks')[0]!.body);
		assert.deepEqual(created, { language: 'en', kind: 'dub', source: { type: 'upload', bytes: 15, fileName: 'dub.mp3', contentType: 'audio/mpeg' } });
		const puts = b.find('PUT', '/api/videos/v1/audio-tracks/t1/upload');
		assert.equal(puts.length, 2);
		assert.equal(puts[1]!.headers.get('authorization')?.startsWith('Bearer '), true);
		assert.equal(b.find('POST', '/api/v1/videos/v1/audio-tracks/t1/complete').length, 1);
	});

	it('deleting all notes is confirmed; export writes Markdown to a file', async () => {
		const b = backend({ 'GET /api/v1/library/notes/export.md': () => new Response('# Notes\n', { headers: { 'Content-Type': 'text/markdown' } }) });
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'notes', 'delete-all'), 2);
		assert.equal(b.find('DELETE', '/api/v1/library/notes').length, 0);
		assert.equal(await run(io, 'notes', 'add', 'v1', '--at', '1:05', '--text', 'Key point'), 0);
		assert.deepEqual(JSON.parse(b.find('POST', '/api/v1/library/notes')[0]!.body), { videoId: 'v1', startMs: 65000, body: 'Key point' });
		const out = join(tempDir(), 'notes.md');
		assert.equal(await run(io, 'notes', 'export', '--out', out), 0);
		assert.equal((await import('node:fs')).readFileSync(out, 'utf8'), '# Notes\n');
	});

	it('a permission the sign-in lacks: says how to sign in with it', async () => {
		const b = backend({ 'POST /api/v1/videos/v1/restore': () => json({ code: 'insufficient_scope', message: 'This needs videos:delete', lang: 'en' }, 403) });
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'videos', 'restore', 'v1'), 1);
		assert.match(io.stderr.join('\n'), /aun auth login --scope "videos:read videos:write videos:publish videos:delete/);
	});
});

describe('aun captions and channels quran (group D)', () => {
	it('uploads a caption file as multipart with its language; refuses other file types', async () => {
		const b = backend();
		const io = await signedIn(b.route);
		const file = join(tempDir(), 'ar.vtt');
		writeFileSync(file, 'WEBVTT\n\n00:00.000 --> 00:02.000\nبسم الله\n');
		assert.equal(await run(io, 'captions', 'upload', 'v1', file, '--language', 'ar', '--default'), 0);
		const up = b.find('POST', '/api/v1/videos/v1/subtitles')[0]!;
		assert.match(up.body, /name="subtitle"; filename="ar\.vtt"/);
		assert.match(up.body, /name="language"\r\n\r\nar/);
		const txt = join(tempDir(), 'notes.txt');
		writeFileSync(txt, 'x');
		assert.equal(await run(io, 'captions', 'upload', 'v1', txt, '--language', 'ar'), 2);
	});

	it('publishes a draft or one version at the version it reads; translate sends from, to and which version', async () => {
		const VERSION = 'cv_01KCJ0000000000000000000AA';
		const b = backend({
			[`GET /api/v1/videos/v1/captions/versions/${VERSION}`]: () => json({ success: true, data: { id: VERSION, language: 'en', version: 4, cues: [] } }),
			'GET /api/v1/videos/v1/captions/drafts/en': () => json({ success: true, data: { language: 'en', version: 7, cues: [] } }),
		});
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'captions', 'draft', 'publish', 'v1', '--language', 'en'), 0);
		assert.deepEqual(JSON.parse(b.find('POST', '/api/v1/videos/v1/captions/drafts/en/publish')[0]!.body), { baseVersion: 7 });
		assert.equal(await run(io, 'captions', 'version', 'publish', 'v1', VERSION), 0, io.stderr.join('\n'));
		assert.deepEqual(JSON.parse(b.find('POST', `/api/v1/videos/v1/captions/versions/${VERSION}/publish`)[0]!.body), { baseVersion: 4 });
		assert.equal(await run(io, 'captions', 'version', 'delete', 'v1', 'nope'), 2);
		assert.equal(await run(io, 'captions', 'translate', 'v1', '--from', 'ar', '--to', 'en,ur', '--caption-version', VERSION), 0, io.stderr.join('\n'));
		const { requestId, ...sent } = JSON.parse(b.find('POST', '/api/v1/videos/v1/captions/translations')[0]!.body);
		assert.deepEqual(sent, { sourceLanguage: 'ar', languages: ['en', 'ur'], sourceVersionId: VERSION });
		assert.match(requestId, /^[0-9a-f-]{36}$/);
	});

	it('sets the channel’s Quran translation and viewer titles', async () => {
		const b = backend();
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'channels', 'quran', 'set', '--language', 'en', '--translation', '20'), 0);
		assert.deepEqual(JSON.parse(b.find('PUT', '/api/v1/channels/ch1/quran-translations/en')[0]!.body), { id: 20 });
		assert.equal(await run(io, 'channels', 'quran', 'viewer-titles', 'off'), 0);
		assert.deepEqual(JSON.parse(b.find('PUT', '/api/v1/channels/ch1/translation-settings')[0]!.body), { viewerTitles: false });
	});
});

describe('aun playlists, live and comments (group E)', () => {
	const KEY = 'sk_live_secret_1234';
	const liveBackend = () =>
		backend({
			'GET /api/v1/live-streams/ls1/ingest': () => json({ success: true, result: { ingest: { url: 'rtmps://ingest.example/live', streamKey: KEY, ffmpegExample: `ffmpeg … rtmps://ingest.example/live/${KEY}` } } }),
			'GET /api/v1/live-streams/ls1': () => json({ success: true, result: { stream: { id: 'ls1', title: 'Taraweeh', status: 'live' } } }),
		});

	it('hides the stream key unless --reveal-key', async () => {
		const b = liveBackend();
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'live', 'ingest', 'ls1', '--json'), 0);
		assert.ok(!io.stdout.join('').includes(KEY));
		assert.match(io.stdout.join(''), /••••1234/);
		assert.equal(await run(io, 'live', 'ingest', 'ls1', '--reveal-key'), 0);
		assert.ok(io.stdout.join('').includes(KEY));
	});

	it('ending a stream, or deleting a live one, needs --yes', async () => {
		const b = liveBackend();
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'live', 'end', 'ls1'), 2);
		assert.match(io.stderr.join('\n'), /End the live stream “Taraweeh”/);
		assert.equal(await run(io, 'live', 'delete', 'ls1'), 2);
		assert.equal(b.find('POST', '/api/v1/live-streams/ls1/end').length + b.find('DELETE', '/api/v1/live-streams/ls1').length, 0);
		assert.equal(await run(io, 'live', 'end', 'ls1', '--yes'), 0);
		assert.equal(b.find('POST', '/api/v1/live-streams/ls1/end').length, 1);
	});

	it('playlists add one or several; a comment reply goes out as the channel', async () => {
		const b = backend();
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'playlists', 'add', 'pl1', '--ids', 'v1,v2'), 0);
		assert.deepEqual(JSON.parse(b.find('POST', '/api/v1/playlists/pl1/videos/bulk')[0]!.body), { videoIds: ['v1', 'v2'] });
		assert.equal(await run(io, 'comments', 'reply', 'v1', 'c1', '--text', 'Thank you'), 0);
		const reply = b.find('POST', '/api/v1/videos/v1/comments')[0]!;
		assert.equal(reply.headers.get('channelId'), 'ch1');
		assert.deepEqual(JSON.parse(reply.body), { text: 'Thank you', parentCommentId: 'c1' });
		assert.equal(await run(io, 'comments', 'bulk', '--action', 'approve', '--items', 'video:v1:c1:Read_1-x,post:p1:c2'), 0);
		assert.deepEqual(JSON.parse(b.find('POST', '/api/v1/channels/ch1/comments/bulk')[0]!.body).items, [
			{ kind: 'video', targetId: 'v1', commentId: 'c1', textVersion: 'Read_1-x' },
			{ kind: 'post', targetId: 'p1', commentId: 'c2' },
		]);
	});
});

describe('aun posts, analytics, import, social and sites (group E part 2)', () => {
	const SECRET = 'whsec_abcdefghijklmnop9876';
	const HOOK = { id: 'wh1', url: 'https://hooks.example.org/in', events: ['video.published'], enabled: true, createdAt: '2026-12-01T00:00:00Z', failureCount: 0 };
	const e2Backend = () =>
		backend({
			'POST /api/v1/social/channel/ch1/webhooks': () => json({ webhook: HOOK, secret: SECRET }, 201),
			'GET /api/v1/social/channel/ch1': () => json({ accounts: [], webhooks: [HOOK] }),
			'POST /api/v1/social/channel/ch1/webhooks/wh1/secret': () => json({ secret: SECRET }),
			'POST /api/v1/youtube-import/oauth/start': () => json({ success: true, url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s' }),
			'GET /api/v1/channels/ch1/analytics/top-content': () => json({ success: true, result: { items: [{ videoId: 'v1', title: 'Tafsir, part 1', views: 12 }], cursor: null } }),
			'PUT /api/v1/sites/channel/ch1/pages/pg1': (req) => (req.headers.get('if-match') === 'v2' ? json({ page: { id: 'pg1' }, etag: 'v3' }) : json({ error: 'changed_elsewhere' }, 412)),
		});

	it('webhook secrets are hidden unless --reveal-secret; a new secret needs --yes', async () => {
		const b = e2Backend();
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'social', 'webhooks', 'add', '--url', 'https://hooks.example.org/in', '--events', 'video.published', '--json'), 0);
		assert.ok(!io.stdout.join('').includes(SECRET));
		assert.match(io.stdout.join(''), /whsec_••••9876/);
		assert.equal(await run(io, 'social', 'webhooks', 'rotate', 'wh1'), 2);
		assert.match(io.stderr.join('\n'), /hooks\.example\.org/);
		assert.equal(b.find('POST', '/api/v1/social/channel/ch1/webhooks/wh1/secret').length, 0);
		assert.equal(await run(io, 'social', 'webhooks', 'rotate', 'wh1', '--yes', '--reveal-secret'), 0);
		assert.ok(io.stdout.join('').includes(SECRET));
	});

	it('analytics as CSV quotes commas; YouTube connect prints the sign-in link', async () => {
		const b = e2Backend();
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'analytics', 'top', '--sort', 'views', '--format', 'csv'), 0);
		assert.equal(io.stdout.at(-1), 'videoId,title,views\nv1,"Tafsir, part 1",12');
		assert.match(b.find('GET', '/api/v1/channels/ch1/analytics/top-content')[0]!.search, /sort=views/);
		assert.equal(await run(io, 'import', 'youtube', 'connect', '--captions'), 0);
		assert.match(io.stdout.at(-1)!, /accounts\.google\.com/);
		assert.deepEqual(JSON.parse(b.find('POST', '/api/v1/youtube-import/oauth/start')[0]!.body), { channelId: 'ch1', locale: 'en', captions: true });
	});

	it('a site page changes only at the etag read; a stale one says to read again', async () => {
		const b = e2Backend();
		const io = await signedIn(b.route);
		const dir = tempDir();
		const file = join(dir, 'page.json');
		writeFileSync(file, JSON.stringify({ status: 'published' }));
		assert.equal(await run(io, 'sites', 'page', 'update', 'pg1', '--file', file), 2);
		assert.equal(await run(io, 'sites', 'page', 'update', 'pg1', '--file', file, '--etag', 'v2'), 0);
		assert.equal(b.find('PUT', '/api/v1/sites/channel/ch1/pages/pg1')[0]!.headers.get('if-match'), 'v2');
		assert.equal(await run(io, 'sites', 'page', 'update', 'pg1', '--file', file, '--etag', 'v1'), 1);
		assert.match(io.stderr.join('\n'), /changed since you read it/);
	});

	it('deleting a post needs --yes; a poll needs two options', async () => {
		const b = e2Backend();
		const io = await signedIn(b.route);
		assert.equal(await run(io, 'posts', 'delete', 'p1'), 2);
		assert.equal(b.find('DELETE', '/api/v1/community/channels/ch1/posts/p1').length, 0);
		assert.equal(await run(io, 'posts', 'create', '--question', 'Which day?', '--options', 'Friday'), 2);
		assert.equal(await run(io, 'posts', 'create', '--text', 'Hello', '--visibility', 'members'), 2);
		assert.equal(await run(io, 'posts', 'create', '--question', 'Which day?', '--options', 'Friday,Saturday'), 0);
		const body = JSON.parse(b.find('POST', '/api/v1/community/channels/ch1/posts')[0]!.body);
		assert.deepEqual(body, { type: 'poll', poll: { question: 'Which day?', options: [{ text: 'Friday' }, { text: 'Saturday' }] } });
	});
});
