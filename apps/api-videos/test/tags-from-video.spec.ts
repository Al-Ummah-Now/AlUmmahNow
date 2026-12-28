/**
 * "From this video": POST /api/channels/:channelId/tag-suggestions (docs/features/25-tag-suggestions.md)
 * and the admin importer's internal route. The queue is a list; the AI job's answer is written as the
 * processor writes it.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import {
	captionDraftKey, captionVersionId, captionVersionKey, MessageType, QURAN_CURRENT_KEY, QuranIndex, quranIndexKey, recordVideoSuggestJob, subtitleTrackKey, VIDEO_SUGGEST_RETRY_MS,
	type CaptionDraft, type SubtitleTrack, type VideoSuggestPayload, type VideoTagSuggestion,
} from '@al-ummah/shared-types';
import { ChannelTagsFromVideo } from '../src/endpoints/channel/channelTags';
import { VideoUpdate } from '../src/endpoints/video/videoUpdate';
import { clearQuranCopyCache } from '../src/lib/quran/copy';
import { deleteVideoSideRecords } from '../src/lib/videoSideRecords';
import adminInternalRouter from '../src/routers/admin.router';
import { buildApp, MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const VERSES = ['قل هو الله أحد', 'الله الصمد', 'لم يلد ولم يولد', 'ولم يكن له كفوا أحد'];
const CHANNEL = { id: 'c1', userId: 'owner', members: [{ userId: 'editor', role: 'editor' }, { userId: 'moderator', role: 'moderator' }] };
const ADMIN = `usr_${'a'.repeat(32)}`;
type Answer = { status: string; suggestions: VideoTagSuggestion[] };

beforeEach(() => clearQuranCopyCache());

function world({ quran = true }: { quran?: boolean } = {}) {
	const db = new SqliteD1();
	const [channels, videos, subtitles, media] = [new MemoryBucket(), new MemoryBucket(), new MemoryBucket(), new MemoryBucket()];
	void channels.put('c1', JSON.stringify(CHANNEL));
	void channels.put('c2', JSON.stringify({ id: 'c2', userId: 'someone' }));
	const syncedAt = new Date().toISOString();
	if (quran) {
		void media.put(QURAN_CURRENT_KEY, JSON.stringify({ version: 'v1', syncedAt }));
		void media.put(quranIndexKey('v1'), JSON.stringify(QuranIndex.build(
			VERSES.flatMap((verse, a) => verse.split(' ').map((imlaei, w) => ({ loc: { surah: 112, ayah: a + 1, word: w + 1 }, imlaei }))), 'v1', syncedAt,
		)));
	}
	const sent: Array<{ type: number; payload: VideoSuggestPayload }> = [];
	const env = {
		SEARCH_DB: db as unknown as D1Database, channels, videos, subtitles, MEDIA_PRIVATE: media, queue: new MemoryQueue(), global_settings: new MemoryBucket(),
		MODERATION_QUEUE: { send: async (message: never) => void sent.push(message) },
	};
	const ask = (userId: string | null, body: unknown, channel = 'c1', roles?: string[]) => buildApp((r) => r.post('/api/channels/:channelId/tag-suggestions', ChannelTagsFromVideo), userId ? { userId, roles } : null)
		.request(`/api/channels/${channel}/tag-suggestions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env);
	const data = async (res: Response | Promise<Response>) => {
		const response = await res;
		assert.equal(response.status, 200, await response.clone().text());
		return ((await response.json()) as { data: Answer }).data;
	};
	const video = (id: string, extra: object = {}) => videos.put(id, JSON.stringify(videoFixture({ id, userId: 'owner', channelId: 'c1', title: 'Untitled', description: '', tags: [], ...extra } as never)));
	const captions = (videoId: string, language: string, lines: string[], kind: CaptionDraft['kind'] = 'source', key = captionDraftKey(videoId, language)) => subtitles.put(key, JSON.stringify({
		v: 1, videoId, language, version: 1, kind, origin: 'transcribed', edited: false, createdAt: syncedAt, updatedAt: syncedAt, updatedBy: 'owner',
		cues: lines.map((text, i) => ({ id: `c${i}`, startMs: i * 2000, endMs: i * 2000 + 1900, segments: [{ type: 'speech', text }] })),
	}));
	/** A caption version's text, made on that day of the month; returns its id */
	const version = async (videoId: string, language: string, day: number, lines: string[], kind?: CaptionDraft['kind']) => {
		const id = captionVersionId(Date.UTC(2026, 11, day));
		await captions(videoId, language, lines, kind, captionVersionKey(videoId, language, id));
		return id;
	};
	/** What viewers get: each track's file, and the list that names them */
	const published = async (videoId: string, tracks: Array<Partial<SubtitleTrack> & { language: string; text: string }>) => {
		for (const { text, ...track } of tracks) await subtitles.put(subtitleTrackKey(videoId, track), `WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n${text}\n`);
		await subtitles.put(`${videoId}/metadata.json`, JSON.stringify({ videoId, tracks: tracks.map(({ text, ...track }) => ({ status: 'ready', ...track, size: text.length })) }));
	};
	const finish = (tags: VideoTagSuggestion[], n = 0) => recordVideoSuggestJob(db as never, sent[n]!.payload.id, { status: 'done', result: tags });
	return { db, env, ask, data, video, captions, sent, finish, subtitles, version, published };
}
const names = (a: Answer) => a.suggestions.map((s) => s.tag);

describe('POST /api/channels/:channelId/tag-suggestions', () => {
	it('is for the channel’s editors: an outsider, a moderator and a site admin are refused, a guest must sign in', async () => {
		const w = world();
		const body = { title: { en: 'Fasting in Ramadan' } };
		for (const who of ['stranger', 'moderator']) assert.equal((await w.ask(who, body)).status, 403, who);
		assert.equal((await w.ask('siteadmin', body, 'c1', ['admin'])).status, 403);
		assert.equal((await w.ask(null, body)).status, 401);
		assert.equal((await w.ask('owner', body, 'none')).status, 404);
		assert.equal(w.sent.length, 0);
		assert.equal((await w.ask('editor', body)).status, 200);
	});

	it('refuses a video of another channel, a deleted one and an unknown one', async () => {
		const w = world();
		await w.video('theirs', { channelId: 'c2', title: 'Fasting in Ramadan' });
		await w.video('gone', { isDeleted: true });
		for (const videoId of ['theirs', 'gone', 'unknown']) {
			const res = await w.ask('owner', { videoId });
			assert.equal(res.status, 404, videoId);
			assert.equal(((await res.json()) as { code: string }).code, 'video_not_found');
		}
		assert.equal(w.sent.length, 0);
	});

	it('a new upload: matches at once, then the AI’s tags when the same request comes again', async () => {
		const w = world();
		const body = { title: { en: 'The rulings of fasting' }, description: { ar: 'درس عن الزكاة' }, tags: ['Fasting'] };
		const first = await w.data(w.ask('owner', body));
		assert.deepEqual(first, { status: 'pending', suggestions: [{ tag: 'زكاة', language: 'ar', source: 'description' }] });
		assert.equal(w.sent.length, 1);
		assert.equal(w.sent[0]!.type, MessageType.VideoSuggest);
		assert.deepEqual(w.sent[0]!.payload.sections.map((s) => s.source), ['title', 'description']);
		assert.equal((await w.data(w.ask('owner', body))).status, 'pending');
		await w.finish([{ tag: 'Rulings', language: 'en', source: 'title' }, { tag: 'fasting', language: 'en', source: 'title' }]);
		assert.deepEqual(await w.data(w.ask('owner', body)), { status: 'done', suggestions: [
			{ tag: 'زكاة', language: 'ar', source: 'description' }, { tag: 'Rulings', language: 'en', source: 'title' },
		] });
		// The same text again, by another editor, is never asked about twice
		await w.data(w.ask('editor', { ...body, tags: [] }));
		assert.equal(w.sent.length, 1);
	});

	it('an existing video: its own title, the transcript and the translated captions, each named as the source', async () => {
		const w = world();
		await w.video('v1', { title: 'Friday sermon', titleLocalized: { en: 'Friday sermon' }, isPublic: false });
		await w.captions('v1', 'ar', ['نتكلم اليوم عن الزكاة', 'والزكاة حق للفقراء']);
		await w.captions('v1', 'en', ['We speak about Zakat', 'and Zakat is a right of the poor'], 'translation');
		await w.captions('v1', 'fr', ['La zakat, la zakat'], 'translation');
		const found = await w.data(w.ask('owner', { videoId: 'v1' }));
		const source = (tag: string) => found.suggestions.find((s) => s.tag === tag)?.source;
		assert.equal(source('Friday sermon'), 'title');
		assert.equal(source('زكاة'), 'transcript');
		assert.equal(source('Zakat'), 'translation');
		assert.deepEqual(w.sent[0]!.payload.sections.map((s) => s.source), ['title', 'transcript', 'translation']);
		// What the form has typed wins over what is stored
		const typed = await w.data(w.ask('owner', { videoId: 'v1', title: { en: 'Hajj' } }));
		assert.ok(names(typed).includes('Hajj') && !names(typed).includes('Friday sermon'));
	});

	it('reads the caption version in use of each language, never an older, a newer unpublished or a replaced one', async () => {
		const w = world();
		await w.video('v1');
		const heard = async () => {
			const found = await w.data(w.ask('owner', { videoId: 'v1', title: { en: `Look ${w.sent.length}` } }));
			return { tags: names(found), sent: JSON.stringify(w.sent.at(-1)!.payload.sections) };
		};
		// From before versions, taken over by them since: neither the old draft nor the old file is read
		await w.captions('v1', 'ar', ['الحج الحج الحج']);
		await w.version('v1', 'ar', 1, ['الصلاة الصلاة الصلاة']);
		const inUse = await w.version('v1', 'ar', 2, ['الزكاة الزكاة الزكاة مصححة']);
		await w.version('v1', 'ar', 3, ['الصيام الصيام الصيام']);
		// The uploaded file viewers have is version 2; its corrections are only in the version
		await w.published('v1', [{ language: 'ar', origin: 'upload', isDefault: true, versionId: inUse, text: 'الزكاة الزكاة الزكاة' }]);
		await w.version('v1', 'en', 1, ['Hajj, Hajj, Hajj'], 'translation');
		await w.version('v1', 'en', 2, ['Zakat, Zakat, Zakat'], 'translation');
		const first = await heard();
		assert.ok(first.sent.includes('مصححة'), 'the version with its corrections');
		assert.ok(first.tags.includes('زكاة') && first.tags.includes('Zakat'), 'nothing published in English: its newest');
		for (const other of ['الحج', 'الصلاة', 'الصيام', 'Hajj']) assert.ok(!first.sent.includes(other), `sent: ${other}`);
		for (const other of ['حج', 'صلاة', 'صيام', 'Hajj']) assert.ok(!first.tags.includes(other), other);

		// Another version is put in use: that one, from then on
		const [, , newest] = [...w.subtitles.store.keys()].filter((k) => k.startsWith('v1/versions/ar/')).sort();
		await w.published('v1', [{ language: 'ar', isAutoGenerated: true, isDefault: true, versionId: newest!.slice('v1/versions/ar/'.length, -'.json'.length), text: 'الصيام الصيام الصيام' }]);
		const second = await heard();
		assert.ok(second.tags.includes('صيام') && !second.tags.includes('زكاة'));
	});

	it('one text a language, however its code is spelled', async () => {
		const w = world();
		await w.video('v1');
		const inUse = await w.version('v1', 'en-US', 1, ['Zakat, Zakat, Zakat']);
		await w.version('v1', 'en-us', 2, ['Hajj, Hajj, Hajj']);
		await w.published('v1', [{ language: 'en-US', isAutoGenerated: true, isDefault: true, versionId: inUse, text: 'Zakat, Zakat, Zakat' }]);
		const found = names(await w.data(w.ask('owner', { videoId: 'v1' })));
		assert.ok(found.includes('Zakat') && !found.includes('Hajj'), found.join());
	});

	it('a video from before caption versions: the one track viewers get of a language that lists two', async () => {
		const w = world();
		await w.video('v1');
		await w.published('v1', [
			{ language: 'en', origin: 'upload', storedAs: 'creator', text: 'Hajj, Hajj, Hajj' },
			{ language: 'en', isAutoGenerated: true, isDefault: true, text: 'Zakat, Zakat, Zakat' },
		]);
		const found = names(await w.data(w.ask('owner', { videoId: 'v1' })));
		assert.ok(found.includes('Zakat') && !found.includes('Hajj'), found.join());
	});

	it('no captions still answers done with what the text gives, and nothing at all answers done with nothing', async () => {
		const w = world();
		w.env.global_settings.put('captions/x', '{}');
		await w.video('v1', { title: 'IMG_2034' });
		assert.deepEqual(await w.data(w.ask('owner', { videoId: 'v1' })), { status: 'done', suggestions: [] });
		assert.deepEqual(await w.data(w.ask('owner', {})), { status: 'done', suggestions: [] });
		assert.equal(w.sent.length, 0, 'nothing to read: no AI job, and never a transcription');
	});

	it('Quran text never comes back as a tag and is never sent to the model', async () => {
		const w = world();
		await w.video('v1', { title: 'تفسير سورة الإخلاص', titleLocalized: { ar: 'تفسير سورة الإخلاص' }, description: 'قال تعالى ﴿ٱللَّهُ ٱلصَّمَدُ﴾' });
		await w.captions('v1', 'ar', Array.from({ length: 4 }, () => VERSES).flat().concat('هذا درس في التوحيد والتوحيد أول الواجبات'));
		const found = await w.data(w.ask('owner', { videoId: 'v1' }));
		assert.ok(names(found).includes('توحيد') && names(found).includes('تفسير'));
		const sent = JSON.stringify(w.sent);
		for (const words of ['يلد', 'يولد', 'كفوا', 'الصمد', 'ٱلصَّمَدُ']) {
			assert.ok(!names(found).some((tag) => tag.includes(words)), words);
			assert.ok(!sent.includes(words), `sent: ${words}`);
		}
		assert.ok(sent.includes('التوحيد'));
	});

	it('switched off, used up, failed or without a queue: done with what matching found', async () => {
		const body = { title: { en: 'Fasting in Ramadan' } };
		const matched = ['Ramadan', 'Fasting'];
		const check = async (w: ReturnType<typeof world>) => {
			const found = await w.data(w.ask('owner', body));
			assert.equal(found.status, 'done');
			assert.deepEqual(names(found).sort(), [...matched].sort());
		};
		const off = world();
		Object.assign(off.env, { AI_CATEGORIZE_ENABLED: 'false' });
		await check(off);
		const used = world();
		await used.env.SEARCH_DB.prepare('INSERT INTO inline_translation_usage (user_id, day, items) VALUES (?, ?, 300)').bind('tags:owner', new Date().toISOString().slice(0, 10)).run();
		await check(used);
		const down = world();
		down.env.MODERATION_QUEUE.send = async () => { throw new Error('queue down'); };
		await check(down);
		for (const status of ['off', 'budget', 'failed'] as const) {
			const w = world();
			assert.equal((await w.data(w.ask('owner', body))).status, 'pending');
			await recordVideoSuggestJob(w.db as never, w.sent[0]!.payload.id, { status });
			await check(w);
			assert.equal(w.sent.length, 1);
			// Much later it is asked about again
			await recordVideoSuggestJob(w.db as never, w.sent[0]!.payload.id, { status }, Date.now() - VIDEO_SUGGEST_RETRY_MS[status] - 1000);
			assert.equal((await w.data(w.ask('owner', body))).status, 'pending');
			assert.equal(w.sent.length, 2);
		}
	});

	it('keeps the suggestions of a video with what the person did with them, until the video is deleted', async () => {
		const w = world();
		await w.video('v1', { title: 'Fasting in Ramadan' });
		await w.data(w.ask('owner', { videoId: 'v1' }));
		const rows = async () => (await w.env.SEARCH_DB.prepare('SELECT source, state, decided_by FROM video_suggestions WHERE video_id = ?').bind('v1').all()).results.map((row) => ({ ...row }));
		assert.deepEqual(await rows(), [{ source: 'vocabulary', state: 'pending', decided_by: null }]);
		const app = buildApp((r) => r.put('/api/videos/:id', VideoUpdate), { userId: 'owner' });
		const saved = await app.request('/api/videos/v1', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tags: ['ramadan', 'mine'] }) }, w.env);
		assert.equal(saved.status, 200, await saved.clone().text());
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(await rows(), [{ source: 'vocabulary', state: 'edited', decided_by: 'owner' }]);
		await deleteVideoSideRecords(w.env as never, 'v1');
		assert.deepEqual(await rows(), []);
		assert.equal((await w.env.SEARCH_DB.prepare('SELECT COUNT(*) AS n FROM video_suggestion_jobs').first<{ n: number }>())!.n, 0);
	});

	it('refuses a body that is not the contract’s', async () => {
		const w = world();
		for (const body of [{ title: 'text' }, { tags: 'a' }, { videoId: '' }, { title: { en: 'x'.repeat(1001) } }]) assert.equal((await w.ask('owner', body)).status, 400, JSON.stringify(body).slice(0, 40));
	});
});

describe('the admin importer (internal route; admin-api checks imports:manage)', () => {
	it('answers what an editor gets, says when it started an AI job, and refuses a video of another channel', async () => {
		const w = world();
		await w.video('v1', { title: 'Fasting in Ramadan' });
		await w.video('theirs', { channelId: 'c2' });
		const app = new Hono();
		app.route('/internal/admin', adminInternalRouter as never);
		const call = (channel: string, body: unknown) => app.request(`/internal/admin/import/channels/${channel}/tag-suggestions`, { method: 'POST', headers: { 'X-Admin-Actor': ADMIN, 'content-type': 'application/json' }, body: JSON.stringify(body) }, w.env);
		const result = async (res: Response) => ((await res.json()) as { result: Answer & { queued: boolean } }).result;
		const first = await result(await call('c1', { videoId: 'v1' }));
		assert.equal(first.queued, true);
		const { queued, ...again } = await result(await call('c1', { videoId: 'v1' }));
		assert.equal(queued, false);
		assert.deepEqual(again, await w.data(w.ask('owner', { videoId: 'v1' })));
		assert.equal((await call('c1', { videoId: 'theirs' })).status, 404);
		assert.equal((await call('none', { title: { en: 'Hajj' } })).status, 404);
		assert.equal((await call('c1', { title: 'x' })).status, 400);
	});
});
