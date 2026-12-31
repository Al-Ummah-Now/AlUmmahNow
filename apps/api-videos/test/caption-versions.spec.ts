/**
 * Caption versions (AUN-CAPTIONS; search migration 0189): every run and upload is a version of its
 * own, viewers see one per language, and what a video had before becomes versions by itself. The API
 * over a real SQLite schema and an in-memory bucket.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CAPTION_VERSION_ID, QURAN_CURRENT_KEY, captionDraftKey, captionDraftVersionKey, captionVersionId, captionVersionKey, currentCaptionKeys, quranTextKey, readCurrentCaptions, readPublishedCaptionFile, kidsContentKey, type CaptionDraft, type CaptionVersion, type SubtitleTrack } from '@al-ummah/shared-types';
import { CaptionDraftDelete, CaptionDraftGet, CaptionDraftPublish, CaptionDraftSave, CaptionDraftsList } from '../src/endpoints/captions/captionDrafts';
import { CaptionVersionDelete, CaptionVersionDownload, CaptionVersionGet, CaptionVersionPublish, CaptionVersionSave, CaptionVersionsList, CaptionVersionUnpublish } from '../src/endpoints/captions/captionVersions';
import { SubtitlesDelete } from '../src/endpoints/video/subtitlesDelete';
import { SubtitlesDownload } from '../src/endpoints/video/subtitlesDownload';
import { SubtitlesGet } from '../src/endpoints/video/subtitlesGet';
import { SubtitlesList } from '../src/endpoints/video/subtitlesList';
import { SubtitlesSetDefault } from '../src/endpoints/video/subtitlesSetDefault';
import { SubtitlesUpload } from '../src/endpoints/video/subtitlesUpload';
import { ensureVersions, hasCaptions } from '../src/lib/captions/versionAdopt';
import { addFileVersion, completeVersion, dropRunVersion, failVersion, insertVersion, publishVersion, unpublishVersion, versionRow, versionsDb, type CaptionVersionsEnv, type NewVersion } from '../src/lib/captions/versions';
import { finishCaptionChangesIfPending } from '../src/lib/captions/finish-changes';
import { listJobs, retryJob } from '../src/lib/admin/jobs';
import { eraseCaptionMinutes, exportCaptionVersions } from '../src/lib/captions/minutes';
import { deleteVideoSideRecords } from '../src/lib/videoSideRecords';
import { clearQuranCopyCache } from '../src/lib/quran/copy';
import adminRouter from '../src/routers/admin.router';
import { JobsQueue, MemoryBucket, MemoryQueue, buildApp, drainJobs, videoFixture } from './helpers';
import { oldRelease } from './caption-old-reader';
import { SqliteD1 } from './search-sqlite-d1';

const COPY = '20261113T034100Z';
const T0 = Date.parse('2026-12-01T10:00:00.000Z');

function setup() {
	const db = new SqliteD1();
	const now = new Date().toISOString();
	const MEDIA_PRIVATE = new MemoryBucket();
	MEDIA_PRIVATE.store.set(QURAN_CURRENT_KEY, JSON.stringify({ v: 1, version: COPY, syncedAt: now, builtAt: now, surahs: 114, words: 77429 }));
	MEDIA_PRIVATE.store.set(quranTextKey(COPY, 112), JSON.stringify({ v: 1, surah: 112, name: { ar: 'الإخلاص', simple: 'Al-Ikhlas' }, ayat: [{ text: 'قُلْ هُوَ ٱللَّهُ أَحَدٌ', words: ['قُلْ', 'هُوَ', 'ٱللَّهُ', 'أَحَدٌ'] }] }));
	const env = {
		SEARCH_DB: db,
		subtitles: new MemoryBucket(),
		MEDIA_PRIVATE,
		videos: new MemoryBucket({ v1: videoFixture(), v2: videoFixture({ id: 'v2' }) }),
		channels: new MemoryBucket({ 'owner-ch': { id: 'owner-ch', userId: 'owner', members: [{ userId: 'ed', role: 'editor' }, { userId: 'mod', role: 'moderator' }] } }),
		profiles: new MemoryBucket({ owner: { id: 'owner', displayName: 'Channel Owner', email: 'owner@example.com' }, ed: { id: 'ed', displayName: 'ed@example.com' } }),
		global_settings: new MemoryBucket(),
		queue: new MemoryQueue(),
		ADMIN_JOBS_QUEUE: new JobsQueue(),
		Audience: 'https://api.test',
	};
	return { ...env, asEnv: env as unknown as CaptionVersionsEnv };
}
type Env = ReturnType<typeof setup>;

const app = (userId: string | null = 'owner') =>
	buildApp((r) => {
		const v = '/api/videos/:videoId/captions/versions';
		r.get(v, CaptionVersionsList);
		r.get(`${v}/:versionId`, CaptionVersionGet);
		r.put(`${v}/:versionId`, CaptionVersionSave);
		r.delete(`${v}/:versionId`, CaptionVersionDelete);
		r.post(`${v}/:versionId/publish`, CaptionVersionPublish);
		r.post(`${v}/:versionId/unpublish`, CaptionVersionUnpublish);
		r.get(`${v}/:versionId/download`, CaptionVersionDownload);
		const d = '/api/videos/:videoId/captions/drafts';
		r.get(d, CaptionDraftsList);
		r.get(`${d}/:language`, CaptionDraftGet);
		r.put(`${d}/:language`, CaptionDraftSave);
		r.delete(`${d}/:language`, CaptionDraftDelete);
		r.post(`${d}/:language/publish`, CaptionDraftPublish);
		const s = '/api/videos/:videoId/subtitles';
		r.get(s, SubtitlesList);
		r.post(s, SubtitlesUpload);
		r.get(`${s}/:language`, SubtitlesGet);
		r.get(`${s}/:language/download`, SubtitlesDownload);
		r.delete(`${s}/:language`, SubtitlesDelete);
		r.put(`${s}/:language/default`, SubtitlesSetDefault);
	}, userId ? { userId } : null);

async function call(e: Env, method: string, path: string, body?: unknown, as: string | null = 'owner') {
	const form = body instanceof FormData;
	const res = await app(as).request(`/api/videos/${path}`, { method, ...(form ? { body } : body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }, e as never);
	const text = await res.text();
	const parsed = text.startsWith('{') ? JSON.parse(text) : null;
	return { status: res.status, text, headers: res.headers, code: parsed?.code ?? parsed?.error, body: parsed, data: parsed?.data };
}
const list = async (e: Env, video = 'v1', language?: string): Promise<CaptionVersion[]> => (await call(e, 'GET', `${video}/captions/versions${language ? `?language=${language}` : ''}`)).data.versions;
const live = async (e: Env, language = 'ar') => (await call(e, 'GET', `v1/subtitles/${language}`, undefined, null)).text;
const tracks = async (e: Env): Promise<SubtitleTrack[]> => (await call(e, 'GET', 'v1/subtitles', undefined, null)).data.tracks;

const cue = (text: string) => ({ id: 'c1', startMs: 0, endMs: 3000, segments: [{ type: 'speech' as const, text }] });

/** A finished run's version, as the processor leaves it. */
async function run(e: Env, text: string, over: Partial<NewVersion> & { cues?: CaptionDraft['cues'] } = {}, at = T0): Promise<string> {
	const { cues, ...row } = over;
	const id = captionVersionId(at);
	const language = row.language ?? 'ar';
	const video = row.video_id ?? 'v1';
	const db = versionsDb(e.asEnv);
	const iso = new Date(at).toISOString();
	await db.batch(insertVersion(db, { id, video_id: video, language, kind: 'transcribe', state: 'in_progress', created_by: 'owner', created_at: iso, ...row }));
	const file = { v: 1, versionId: id, videoId: video, language, version: 1, kind: row.kind === 'translate' ? 'translation' : 'source', origin: row.kind === 'translate' ? 'translation' : 'transcription', edited: false, machine: { provider: 'workers-ai', model: 'm', jobId: row.job_id ?? undefined }, cues: cues ?? [cue(text)], createdAt: iso, updatedAt: iso, updatedBy: '' };
	await e.subtitles.put(captionVersionKey(video, language, id), JSON.stringify(file));
	assert.equal(await completeVersion(e.asEnv, (await versionRow(e.asEnv, video, id))!), true);
	return id;
}
const publish = (e: Env, id: string, baseVersion = 1, as: string | null = 'owner') => call(e, 'POST', `v1/captions/versions/${id}/publish`, { baseVersion }, as);

/** More than an hour passes with the cron ticking, and the job for the files of the release before runs. */
async function anHourLater(e: Env): Promise<void> {
	await versionsDb(e.asEnv).prepare("UPDATE caption_old_files SET due_at = '2026-01-01T00:00:00.000Z'").run().catch(() => undefined);
	await finishCaptionChangesIfPending(e as never);
	await drainJobs(e as never);
}
const oldPlaces = (e: Env) => [...e.subtitles.store.keys()].filter((k) => /^v1\/(?:[^/]+\.(?:creator|machine)\.vtt|original\/.*|drafts\/.*)$/.test(k)).sort();

beforeEach(() => clearQuranCopyCache());

describe('caption versions: list, edit, publish, delete', () => {
	it('lists newest first with numbers per language, runs at work and failed ones included', async () => {
		const e = setup();
		const a = await run(e, 'one', {}, T0);
		const en = await run(e, 'hello', { language: 'en', kind: 'translate', source_version_id: a, source_language: 'ar', source_number: 1 }, T0 + 1000);
		const db = versionsDb(e.asEnv);
		const [working, failed] = [captionVersionId(T0 + 2000), captionVersionId(T0 + 3000)];
		for (const [id, s] of [[working, 2], [failed, 3]] as const) await db.batch(insertVersion(db, { id, video_id: 'v1', language: 'ar', kind: 'device', state: 'in_progress', created_by: 'ed', created_at: new Date(T0 + s * 1000).toISOString() }));
		await failVersion(e.asEnv, failed, 'failed');
		// The one at work started just now
		await db.prepare('UPDATE caption_versions SET created_at = ? WHERE id = ?').bind(new Date().toISOString(), working).run();

		const all = await list(e);
		assert.deepEqual(all.map((v) => [v.language, v.number, v.kind, v.state, v.published]), [['ar', 2, 'device', 'in_progress', false], ['ar', 3, 'device', 'failed', false], ['en', 1, 'translate', 'ready', false], ['ar', 1, 'transcribe', 'ready', false]]);
		assert.ok(all.every((v) => CAPTION_VERSION_ID.test(v.id) && v.videoId === 'v1'));
		assert.equal(all[1]!.error, 'failed');
		const translation = all.find((v) => v.id === en)!;
		assert.deepEqual([translation.sourceVersionId, translation.sourceLanguage, translation.sourceNumber], [a, 'ar', 1]);
		assert.deepEqual(translation.createdBy, { id: 'owner', name: 'Channel Owner' });
		assert.equal(all[0]!.createdBy, undefined, 'a name that is an email is never shown');
		assert.ok(!JSON.stringify(all).includes('@') && !JSON.stringify(all).includes('workers-ai'), 'no email, and no provider for the channel');
		assert.deepEqual((await list(e, 'v1', 'EN')).map((v) => v.id), [en]);
	});

	it('saving one changes only that one, checks the save it was loaded at, and does not reach viewers', async () => {
		const e = setup();
		const [a, b] = [await run(e, 'one'), await run(e, 'two', {}, T0 + 1)];
		await publish(e, a);
		const saved = await call(e, 'PUT', `v1/captions/versions/${a}`, { baseVersion: 1, cues: [cue('one, corrected')] }, 'ed');
		assert.equal(saved.status, 200);
		assert.deepEqual([saved.data.version, saved.data.edited, saved.data.published, saved.data.publishedVersion], [2, true, true, 1]);
		assert.match(await live(e), /one$/m);
		const stale = await call(e, 'PUT', `v1/captions/versions/${a}`, { baseVersion: 1, cues: [cue('late')] });
		assert.deepEqual([stale.status, stale.code, stale.body.version], [409, 'draft_conflict', 2]);
		assert.deepEqual([(await publish(e, a, 1)).status, (await publish(e, a, 1)).body.version], [409, 2]);
		const other = await call(e, 'GET', `v1/captions/versions/${b}`);
		assert.deepEqual([other.data.version, other.data.cueCount, other.data.cues[0].segments[0].text], [1, 1, 'two']);
		assert.equal((await publish(e, a, 2)).status, 200);
		assert.match(await live(e), /one, corrected/);
		assert.equal((await call(e, 'PUT', `v1/captions/versions/${a}`, { baseVersion: 2, cues: [{ id: 'c1', startMs: 5, endMs: 1, segments: [] }] })).status, 400);
	});

	it('publishing one takes the other down, which stays and can come back; viewers always have one track', async () => {
		const e = setup();
		const [a, b] = [await run(e, 'first'), await run(e, 'second', {}, T0 + 1)];
		const first = await publish(e, a);
		assert.equal(first.status, 200);
		assert.deepEqual([first.data.version.id, first.data.version.published, first.data.version.publishedVersion], [a, true, 1]);
		assert.match(await live(e), /first/);
		await publish(e, b);
		assert.match(await live(e), /second/);
		assert.deepEqual((await list(e)).map((v) => [v.number, v.published]), [[2, true], [1, false]]);
		assert.equal((await tracks(e)).length, 1);
		assert.equal((e.videos.read('v1') as any).subtitles.length, 1);
		await publish(e, a);
		assert.match(await live(e), /first/);
		assert.deepEqual(e.queue.messages.map((m) => m.payload.action), ['caption_publish', 'caption_publish', 'caption_publish'], 'each swap refreshes search and the pages');
	});

	it('a browser that has the captions asks again on each use, so it shows the new version at once', async () => {
		const e = setup();
		const [a, b] = [await run(e, 'one', {}, T0), await run(e, 'two', {}, T0 + 1000)];
		await publish(e, a);
		const first = await call(e, 'GET', 'v1/subtitles/ar', undefined, null);
		assert.equal(first.headers.get('cache-control'), 'public, no-cache');
		const etag = first.headers.get('etag')!;
		assert.match(etag, /^"[^"]+"$/);
		const again = (tag: string) => app(null).request('/api/videos/v1/subtitles/ar', { headers: { 'If-None-Match': tag } }, e as never);
		assert.equal((await again(etag)).status, 304, 'nothing new: no second download');
		assert.equal((await again(`W/${etag}`)).status, 304, 'compressed on the way');
		await publish(e, b);
		const swapped = await again(etag);
		assert.equal(swapped.status, 200);
		assert.match(await swapped.text(), /two/);
	});

	it('unpublish leaves the version and gives viewers none; doing it twice is fine', async () => {
		const e = setup();
		const a = await run(e, 'first');
		await publish(e, a);
		for (let i = 0; i < 2; i++) {
			const down = await call(e, 'POST', `v1/captions/versions/${a}/unpublish`);
			assert.deepEqual([down.status, down.data.version.published, down.data.version.publishedVersion], [200, false, undefined]);
		}
		assert.equal((await call(e, 'GET', 'v1/subtitles/ar', undefined, null)).status, 404);
		assert.equal((await call(e, 'GET', 'v1/subtitles/ar/download')).status, 404);
		assert.deepEqual(await tracks(e), []);
		assert.equal((e.videos.read('v1') as any).hasSubtitles, false);
		assert.equal(await readPublishedCaptionFile(e.subtitles as never, 'v1', 'ar'), null, 'nor does search find it');
		assert.equal((await list(e)).length, 1);
		await publish(e, a);
		assert.match(await live(e), /first/);
	});

	it('refuses to delete the published one; deleting another removes only its files, and its translations stay', async () => {
		const e = setup();
		const [a, b] = [await run(e, 'first'), await run(e, 'second', {}, T0 + 1)];
		const en = await run(e, 'hello', { language: 'en', kind: 'translate', source_version_id: b, source_language: 'ar', source_number: 2 }, T0 + 2);
		await publish(e, a);
		const refused = await call(e, 'DELETE', `v1/captions/versions/${a}`);
		assert.deepEqual([refused.status, refused.code], [409, 'version_published']);
		assert.equal((await call(e, 'DELETE', `v1/captions/versions/${b}`)).status, 200);
		assert.deepEqual([...e.subtitles.store.keys()].filter((k) => k.includes(b)), []);
		const left = await list(e);
		assert.deepEqual(left.map((v) => v.id), [en, a]);
		assert.deepEqual([left[0]!.sourceNumber, left[0]!.sourceLanguage], [2, 'ar']);
		assert.match(await live(e), /first/);
		// Its number is not given out again
		await run(e, 'third', {}, T0 + 3);
		assert.equal((await list(e, 'v1', 'ar'))[0]!.number, 3);
		const working = captionVersionId(T0 + 4);
		await versionsDb(e.asEnv).batch(insertVersion(versionsDb(e.asEnv), { id: working, video_id: 'v1', language: 'ar', kind: 'review', state: 'in_progress', created_at: new Date().toISOString() }));
		assert.equal((await call(e, 'DELETE', `v1/captions/versions/${working}`)).code, 'version_in_progress');
		assert.equal((await publish(e, working)).code, 'version_not_ready');
	});

	it('404 for an unknown id and for another video’s version, on every route', async () => {
		const e = setup();
		const other = await run(e, 'theirs', { video_id: 'v2' });
		for (const id of [other, captionVersionId(T0), 'cv_nope']) {
			for (const [method, path, body] of [['GET', ''], ['PUT', '', { baseVersion: 1, cues: [cue('x')] }], ['DELETE', ''], ['POST', '/publish', { baseVersion: 1 }], ['POST', '/unpublish'], ['GET', '/download']] as const) {
				const r = await call(e, method, `v1/captions/versions/${id}${path}`, body);
				assert.deepEqual([r.status, r.code], [404, 'version_not_found'], `${method} ${path} ${id}`);
			}
		}
		assert.equal((await list(e, 'v2')).length, 1);
	});

	it('only the owner and channel roles that may edit; viewers never reach an unpublished version', async () => {
		const e = setup();
		const [a, b] = [await run(e, 'PUBLIC'), await run(e, 'SECRET', {}, T0 + 1)];
		await publish(e, a);
		for (const who of ['stranger', 'mod']) {
			for (const [method, path, body] of [['GET', ''], ['GET', `/${b}`], ['PUT', `/${b}`, { baseVersion: 1, cues: [cue('x')] }], ['DELETE', `/${b}`], ['POST', `/${b}/publish`, { baseVersion: 1 }], ['POST', `/${b}/unpublish`], ['GET', `/${b}/download`]] as const) {
				assert.equal((await call(e, method, `v1/captions/versions${path}`, body, who)).status, 403, `${who} ${method} ${path}`);
			}
		}
		assert.equal((await call(e, 'GET', 'v1/captions/versions', undefined, 'ed')).status, 200);
		const seen = [await live(e), JSON.stringify(await tracks(e)), (await call(e, 'GET', 'v1/subtitles/ar?track=machine', undefined, null)).text, (await call(e, 'GET', `v1/subtitles/${b}`, undefined, null)).text];
		for (const text of seen) assert.ok(!text.includes('SECRET') && !text.includes(b));
		assert.ok(!JSON.stringify(e.videos.read('v1')).includes(b));
	});

	it('downloads any version: accepted Quran is filled per request, never stored or cached', async () => {
		const e = setup();
		const a = await run(e, '', { cues: [cue('speech'), { id: 'c2', startMs: 3000, endMs: 6000, segments: [{ type: 'quran', range: '112:1:1-112:1:4', status: 'accepted' }] }] });
		for (const format of ['vtt', 'srt']) {
			const file = await call(e, 'GET', `v1/captions/versions/${a}/download?format=${format}`);
			assert.equal(file.status, 200);
			assert.equal(file.headers.get('cache-control'), 'no-store');
			assert.match(file.headers.get('content-disposition')!, new RegExp(`version-1\\.${format}`));
			assert.match(file.text, /قُلْ هُوَ/);
			assert.match(file.text, /Quran Foundation/);
		}
		await publish(e, a);
		assert.match(await live(e), /قُلْ هُوَ/);
		for (const [key, value] of e.subtitles.store) assert.ok(!value.includes('قُلْ هُوَ'), `${key} holds a reference only`);
	});
});

describe('caption versions: at the same moment', () => {
	it('two publishes: one wins, the other is an ordinary version, and file, list and record agree', async () => {
		const e = setup();
		const ids = await Promise.all([1, 2, 3, 4].map((n) => run(e, `text ${n}`, {}, T0 + n)));
		for (let round = 0; round < 5; round++) {
			const answers = await Promise.all(ids.map((id) => publish(e, id)));
			assert.deepEqual(answers.map((a) => a.status), [200, 200, 200, 200]);
			const versions = await list(e);
			const winner = versions.filter((v) => v.published);
			assert.equal(winner.length, 1);
			const said = (await call(e, 'GET', `v1/captions/versions/${winner[0]!.id}`)).data.cues[0].segments[0].text;
			assert.match(await live(e), new RegExp(said));
			assert.deepEqual((await tracks(e)).map((t) => t.versionId), [winner[0]!.id]);
			assert.deepEqual((e.videos.read('v1') as any).subtitles.map((t: SubtitleTrack) => t.versionId), [winner[0]!.id]);
		}
	});

	it('viewers have a track at every moment of a swap', async () => {
		const e = setup();
		const [a, b] = [await run(e, 'AAA'), await run(e, 'BBB', {}, T0 + 1)];
		await publish(e, a);
		// Storage takes a moment, so looks land between the steps of a swap
		const put = e.subtitles.put.bind(e.subtitles);
		e.subtitles.put = async (...args: any[]) => {
			await new Promise((r) => setTimeout(r, 1));
			return (put as any)(...args);
		};
		let done = false;
		let looks = 0;
		const watch = (async () => {
			while (!done) {
				const r = await call(e, 'GET', 'v1/subtitles/ar', undefined, null);
				assert.equal(r.status, 200);
				assert.match(r.text, /AAA|BBB/);
				assert.equal((await tracks(e)).length, 1);
				looks++;
				await new Promise((r) => setImmediate(r));
			}
		})();
		for (let i = 0; i < 30; i++) await publish(e, i % 2 ? a : b);
		done = true;
		await watch;
		assert.ok(looks > 20, `${looks} looks`);
	});

	it('publish and unpublish: they end as the last database step says', async () => {
		const e = setup();
		const a = await run(e, 'text');
		for (let i = 0; i < 6; i++) {
			await Promise.all([publishVersion(e.asEnv, { videoId: 'v1', id: a, userId: 'owner' }), unpublishVersion(e.asEnv, 'v1', a)]);
			const row = (await versionRow(e.asEnv, 'v1', a))!;
			assert.equal((await tracks(e)).length, Number(row.published));
			assert.equal((await call(e, 'GET', 'v1/subtitles/ar', undefined, null)).status, Number(row.published) ? 200 : 404);
		}
	});

	it('the database itself refuses a second published version', async () => {
		const e = setup();
		const [a, b] = [await run(e, 'a'), await run(e, 'b', { language: 'AR' }, T0 + 1)];
		await publish(e, a);
		await assert.rejects(async () => versionsDb(e.asEnv).prepare('UPDATE caption_versions SET published = 1 WHERE id = ?').bind(b).run(), /UNIQUE/);
	});

	it('a publish that stopped after the database step is finished by the next look', async () => {
		const e = setup();
		const [a, b] = [await run(e, 'before'), await run(e, 'after', {}, T0 + 1)];
		await publish(e, a);
		const put = e.subtitles.put.bind(e.subtitles);
		e.subtitles.put = async (key: string, ...rest: any[]) => {
			if (key === 'v1/ar.vtt') throw new Error('the worker died');
			return (put as any)(key, ...rest);
		};
		assert.equal((await publish(e, b)).status, 500);
		assert.match(await live(e), /before/, 'viewers still have the old one');
		e.subtitles.put = put;
		await list(e);
		assert.match(await live(e), /after/);
	});
});

describe('caption versions: files the channel brings', () => {
	const upload = (e: Env, text: string, fields: Record<string, string> = {}, type = 'srt') => {
		const form = new FormData();
		form.set('subtitle', type === 'srt' ? `1\n00:00:01,000 --> 00:00:02,000\n${text}\n` : `WEBVTT\n\n00:01.000 --> 00:02.000\n${text}\n`);
		form.set('language', 'ar');
		for (const [k, v] of Object.entries(fields)) form.set(k, v);
		return call(e, 'POST', 'v1/subtitles', form);
	};

	it('an upload is a version, published at once; what was live stays as a version', async () => {
		const e = setup();
		await publish(e, await run(e, 'machine words'));
		const up = await upload(e, 'my words', { label: 'Mine', isDefault: 'true' });
		assert.equal(up.status, 200);
		assert.deepEqual([up.data.track.origin, up.data.track.label, up.data.track.isDefault, up.data.versionId], ['upload', 'Mine', true, up.data.track.versionId]);
		assert.deepEqual((await list(e)).map((v) => [v.number, v.kind, v.published]).sort(), [[1, 'transcribe', false], [2, 'upload', true]]);
		assert.match(await live(e), /my words/);
		assert.match((await call(e, 'GET', 'v1/subtitles/ar?format=srt', undefined, null)).text, /00:00:01,000/, 'the file as it was uploaded');
		assert.equal((await call(e, 'GET', 'v1/subtitles/ar?format=sbv', undefined, null)).status, 404);

		// Edited: it is no longer the file that was uploaded
		await call(e, 'PUT', `v1/captions/versions/${up.data.versionId}`, { baseVersion: 1, cues: [cue('my corrected words')] });
		await publish(e, up.data.versionId, 2);
		assert.match(await live(e), /my corrected words/);
		assert.equal((await call(e, 'GET', 'v1/subtitles/ar?format=srt', undefined, null)).status, 404);
		assert.equal((await tracks(e))[0]!.isDefault, true, 'still the default');
	});

	it('the answer to an upload carries the video view, not the stored record', async () => {
		const e = setup();
		e.videos.store.set('v1', JSON.stringify(videoFixture({ sourceFile: { name: 'a.mp4', size: 10, edgeHash: 'e'.repeat(64) }, sourceSha256: 'a'.repeat(64) } as never)));
		const up = await upload(e, 'my words');
		assert.equal(up.data.video.subtitles.length, 1);
		for (const field of ['sourceFile', 'sourceSha256', 'comments']) assert.ok(!(field in up.data.video), field);
	});

	it('an explicit publish may take an upload’s place, and the upload can come back as it was', async () => {
		const e = setup();
		const up = await upload(e, 'my words');
		const machine = await run(e, 'machine words', {}, Date.now() + 5);
		assert.equal((await publish(e, machine)).status, 200);
		assert.match(await live(e), /machine words/);
		assert.equal((await tracks(e))[0]!.isAutoGenerated, true);
		await publish(e, up.data.versionId);
		assert.match(await live(e), /my words/);
		assert.match((await call(e, 'GET', 'v1/subtitles/ar?format=srt', undefined, null)).text, /my words/);
	});

	it('"delete" of older apps takes the track down and keeps the version', async () => {
		const e = setup();
		await upload(e, 'my words');
		assert.equal((await call(e, 'DELETE', 'v1/subtitles/ar?track=machine')).status, 404, 'not the track that was named');
		assert.equal((await call(e, 'DELETE', 'v1/subtitles/ar')).status, 200);
		assert.equal((await call(e, 'GET', 'v1/subtitles/ar', undefined, null)).status, 404);
		assert.deepEqual((await list(e)).map((v) => [v.kind, v.published]), [['upload', false]]);
		assert.equal((await call(e, 'DELETE', 'v1/subtitles/ar')).status, 404);
	});

	it('one default for the video, whatever languages it has', async () => {
		const e = setup();
		await upload(e, 'عربي', { isDefault: 'true' });
		await upload(e, 'english', { language: 'en' });
		const set = await call(e, 'PUT', 'v1/subtitles/en/default');
		assert.equal(set.status, 200);
		assert.deepEqual((await tracks(e)).map((t) => [t.language, !!t.isDefault]), [['ar', false], ['en', true]]);
		assert.equal((await call(e, 'PUT', 'v1/subtitles/fr/default')).status, 404);
	});

	it('an automatic import never takes the place of what viewers see, and twice is one version', async () => {
		const e = setup();
		await publish(e, await run(e, 'live'));
		const add = () => addFileVersion(e.asEnv, { videoId: 'v1', language: 'ar', kind: 'import', vtt: 'WEBVTT\n\n00:01.000 --> 00:02.000\nimported\n', original: 'x', format: 'vtt', userId: null, once: true });
		const [x, y] = [await add(), await add()];
		assert.equal(x.id, y.id);
		await publishVersion(e.asEnv, { videoId: 'v1', id: x.id, userId: null, onlyIfNone: true, makeDefault: true });
		assert.match(await live(e), /live/);
		assert.ok(!(await tracks(e))[0]!.isDefault);
		assert.equal((await list(e)).length, 2);
	});
});

describe('caption versions: what a video had before', () => {
	const vtt = (text: string) => `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${text}\n`;
	const legacyDraft = (over: Partial<CaptionDraft> = {}): CaptionDraft => ({ v: 1, videoId: 'v1', language: 'ar', version: 3, kind: 'source', origin: 'transcription', edited: true, machine: { provider: 'workers-ai', jobId: 'job-1' }, cues: [cue('draft now')], createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-03T00:00:00.000Z', updatedBy: 'owner', ...over });
	const legacyTrack = (over: Partial<SubtitleTrack>): SubtitleTrack => ({ id: 't', language: 'ar', label: 'العربية', kind: 'subtitles', uploadedBy: 'owner', uploadedAt: '2026-11-02T00:00:00.000Z', fileSize: new TextEncoder().encode(vtt('published then')).length, format: 'vtt', url: 'https://api.test/api/videos/v1/subtitles/ar', status: 'ready', ...over });

	/** A draft published at its second save and edited since, beside the creator's own file. */
	function before(opts: { creatorDefault?: boolean; both?: boolean } = {}) {
		const e = setup();
		const list = [legacyTrack({ id: 'machine', origin: 'machine_edited', isAutoGenerated: true, version: 2, ...(opts.both ? { storedAs: 'machine' as const } : {}), isDefault: opts.both && !opts.creatorDefault })];
		if (opts.both) list.unshift(legacyTrack({ id: 'creator', origin: 'upload', uploadedAt: '2026-10-01T00:00:00.000Z', format: 'srt', isDefault: opts.creatorDefault, label: 'My captions' }));
		const s = e.subtitles.store;
		s.set(captionDraftKey('v1', 'ar'), JSON.stringify(legacyDraft({ publishedVersion: 2, publishedAt: '2026-11-02T00:00:00.000Z' })));
		s.set(captionDraftVersionKey('v1', 'ar', 2), JSON.stringify(legacyDraft({ version: 2, cues: [cue('published then')] })));
		s.set(opts.both ? 'v1/ar.machine.vtt' : 'v1/ar.vtt', vtt('published then'));
		if (opts.both) {
			s.set('v1/ar.vtt', vtt('uploaded'));
			s.set('v1/original/ar.srt', '1\n00:00:01,000 --> 00:00:02,000\nuploaded\n');
		}
		s.set('v1/metadata.json', JSON.stringify({ videoId: 'v1', tracks: list, dateCreated: 'x', dateModified: 'x' }));
		const video = e.videos.read('v1') as any;
		e.videos.store.set('v1', JSON.stringify({ ...video, subtitles: list, hasSubtitles: true, subtitleLanguages: ['ar'] }));
		return e;
	}

	it('viewers read the same before anybody opens Studio, one track per language', async () => {
		const e = before({ both: true, creatorDefault: true });
		assert.match(await live(e), /uploaded/);
		assert.deepEqual((await tracks(e)).map((t) => t.id), ['creator']);
		assert.match(await (await readPublishedCaptionFile(e.subtitles as never, 'v1', 'ar'))!.text(), /uploaded/);
	});

	it('a published draft edited since is one version: its text now, and what viewers have', async () => {
		const e = before();
		const key = await kidsContentKey(e.videos.read('v1'));
		const versions = await list(e);
		assert.deepEqual(versions.map((v) => [v.number, v.kind, v.version, v.edited, v.published, v.publishedVersion, v.createdAt]), [[1, 'transcribe', 3, true, true, 2, '2026-11-01T00:00:00.000Z']]);
		assert.match(await live(e), /published then/);
		assert.equal((await call(e, 'GET', `v1/captions/versions/${versions[0]!.id}`)).data.cues[0].segments[0].text, 'draft now');
		assert.equal(await kidsContentKey(e.videos.read('v1')), key, 'a decision about the video stands: nothing it was about changed');
	});

	it('of two live tracks the default one stays published, the other becomes an ordinary version', async () => {
		for (const creatorDefault of [true, false]) {
			const e = before({ both: true, creatorDefault });
			const versions = await list(e);
			assert.deepEqual(versions.map((v) => [v.kind, v.published]).sort(), [['transcribe', !creatorDefault], ['upload', creatorDefault]]);
			assert.match(await live(e), creatorDefault ? /uploaded/ : /published then/);
			assert.equal((await tracks(e)).length, 1);
			await anHourLater(e);
			assert.deepEqual([...e.subtitles.store.keys()].filter((k) => /^v1\/ar\..*vtt$/.test(k)), ['v1/ar.vtt']);
			assert.equal((await list(e)).length, 2);
			const mine = versions.find((v) => v.kind === 'upload')!;
			await publish(e, mine.id);
			assert.equal((await tracks(e))[0]!.label, 'My captions');
			assert.match((await call(e, 'GET', 'v1/subtitles/ar?format=srt', undefined, null)).text, /00:00:01,000/);
		}
	});

	it('run twice, also at the same moment, it changes nothing more', async () => {
		const e = before({ both: true });
		await Promise.all([1, 2, 3, 4].map(() => ensureVersions(e.asEnv, 'v1')));
		const once = await list(e);
		assert.equal(once.length, 2);
		const files = JSON.stringify([...e.subtitles.store].sort());
		for (let i = 0; i < 3; i++) await ensureVersions(e.asEnv, 'v1');
		assert.deepEqual(await list(e), once);
		assert.equal(JSON.stringify([...e.subtitles.store].sort()), files);
	});

	it('stopping anywhere on the way loses nothing: the next look finishes it, and viewers keep their captions', async () => {
		for (let stop = 1; stop < 24; stop++) {
			const e = before({ both: true, creatorDefault: true });
			let left = stop;
			const put = e.subtitles.put.bind(e.subtitles);
			e.subtitles.put = async (...args: any[]) => {
				if (--left <= 0) throw new Error('the worker died');
				return (put as any)(...args);
			};
			await ensureVersions(e.asEnv, 'v1').catch(() => undefined);
			assert.match(await live(e), /uploaded/, `after ${stop}`);
			e.subtitles.put = put;
			const versions = await list(e);
			assert.deepEqual(versions.map((v) => [v.kind, v.published]).sort(), [['transcribe', false], ['upload', true]], `after ${stop}`);
			assert.match(await live(e), /uploaded/);
			assert.equal((await tracks(e)).length, 1);
		}
	});

	it('a draft an older worker writes again during the deploy becomes a version of its own', async () => {
		const e = before();
		await list(e);
		await e.subtitles.put(captionDraftKey('v1', 'ar'), JSON.stringify(legacyDraft({ version: 4, cues: [cue('from the old worker')], updatedAt: '2026-12-02T00:00:00.000Z' })));
		const versions = await list(e);
		assert.equal(versions.length, 2);
		const texts = await Promise.all(versions.map(async (v) => (await call(e, 'GET', `v1/captions/versions/${v.id}`)).data.cues[0].segments[0].text));
		assert.deepEqual(texts.sort(), ['draft now', 'from the old worker']);
		assert.match(await live(e), /published then/);
	});

	it('a deleted version does not come back from the older draft', async () => {
		const e = setup();
		e.subtitles.store.set(captionDraftKey('v1', 'ar'), JSON.stringify(legacyDraft()));
		const [only] = await list(e);
		assert.equal((await call(e, 'DELETE', `v1/captions/versions/${only!.id}`)).status, 200);
		assert.deepEqual(await list(e), []);
		const gone = async () => {
			assert.deepEqual(await list(e), []);
			assert.equal(await hasCaptions(e.asEnv, 'v1'), false);
			assert.equal(await readCurrentCaptions(e.subtitles as never, 'v1', 'ar'), null, 'nobody reads it, also while the file is still there');
		};
		await gone();
		await anHourLater(e);
		assert.deepEqual(oldPlaces(e), []);
		await gone();
	});
});

/** An upload in Studio or an older app. */
const uploadFile = (e: Env, text: string, type: 'srt' | 'vtt' = 'srt') => {
	const form = new FormData();
	form.set('subtitle', type === 'srt' ? `1\n00:00:01,000 --> 00:00:02,000\n${text}\n` : `WEBVTT\n\n00:01.000 --> 00:02.000\n${text}\n`);
	form.set('language', 'ar');
	return call(e, 'POST', 'v1/subtitles', form);
};
const get = (e: Env, format: string) => call(e, 'GET', `v1/subtitles/ar?format=${format}`, undefined, null);

/** From now on `method` of the bucket fails where `when` says so; the answer ends it. */
function broken(bucket: MemoryBucket, method: 'put' | 'delete' | 'list', when: (key: string) => boolean = () => true): () => void {
	const real = (bucket as any)[method].bind(bucket);
	(bucket as any)[method] = async (arg: any, ...rest: any[]) => {
		const keys = method === 'list' ? [arg?.prefix ?? ''] : [arg].flat();
		if (keys.some(when)) throw new Error('storage is down');
		return real(arg, ...rest);
	};
	return () => void ((bucket as any)[method] = real);
}

describe('caption versions: nothing is lost, mixed or left behind when a step fails', () => {
	const addJob = (e: Env, id: string, versionId: string | null, status: string) =>
		versionsDb(e.asEnv)
			.prepare(
				`INSERT INTO caption_jobs (id, idempotency_key, video_id, channel_id, subject_id, requested_by, kind, language, model, provider, status, minutes_reserved, created_at, updated_at, version_id)
				 VALUES (?1, ?1, 'v1', 'owner-ch', 'owner', 'owner', 'transcribe', 'ar', 'm', 'workers-ai', ?2, 1, ?3, ?3, ?4)`,
			)
			.bind(id, status, new Date().toISOString(), versionId);

	it('a run that starts while the list is being read keeps its version and its text', async () => {
		const e = setup();
		// An older draft makes the read take longer: it becomes a version, and the rows are read again
		e.subtitles.store.set(captionDraftKey('v1', 'ar'), JSON.stringify({ v: 1, videoId: 'v1', language: 'ar', version: 1, kind: 'source', origin: 'on_device', edited: false, cues: [cue('older')], createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', updatedBy: 'owner' }));
		const started = captionVersionId(Date.now());
		const read = e.subtitles.get.bind(e.subtitles);
		let once = true;
		e.subtitles.get = async (key: string) => {
			if (key === captionDraftKey('v1', 'ar') && once) {
				once = false;
				const db = versionsDb(e.asEnv);
				await db.batch([...insertVersion(db, { id: started, video_id: 'v1', language: 'ar', kind: 'transcribe', state: 'in_progress', job_id: 'job-new', created_at: new Date().toISOString() }), addJob(e, 'job-new', started, 'transcribing')]);
				await e.subtitles.put(captionVersionKey('v1', 'ar', started), JSON.stringify({ versionId: started, cues: [cue('just written')] }));
			}
			return read(key);
		};
		const versions = await list(e);
		assert.deepEqual(versions.map((v) => [v.id === started, v.state]), [[true, 'in_progress'], [false, 'ready']]);
		assert.ok(e.subtitles.store.has(captionVersionKey('v1', 'ar', started)));
	});

	it('only the version of a canceled run is dropped, whoever asks and whatever they had read', async () => {
		const e = setup();
		const db = versionsDb(e.asEnv);
		const id = captionVersionId(T0);
		await db.batch([...insertVersion(db, { id, video_id: 'v1', language: 'ar', kind: 'transcribe', state: 'in_progress', job_id: 'job-1', created_at: new Date(T0).toISOString() }), addJob(e, 'job-1', id, 'queued')]);
		const row = (await versionRow(e.asEnv, 'v1', id))!;
		await dropRunVersion(e.asEnv, row);
		assert.ok(await versionRow(e.asEnv, 'v1', id), 'its run is at work');
		await failVersion(e.asEnv, id, 'failed');
		assert.equal((await versionRow(e.asEnv, 'v1', id))!.state, 'in_progress', 'its run was started again');
		await db.prepare("UPDATE caption_jobs SET status = 'cancelled' WHERE id = 'job-1'").run();
		await dropRunVersion(e.asEnv, row);
		assert.equal(await versionRow(e.asEnv, 'v1', id), null);
	});

	it('every format viewers can ask for is of the one published version, also when a swap stops half way', async () => {
		const e = setup();
		assert.equal((await uploadFile(e, 'first file')).status, 200);
		const machine = await run(e, 'machine words', {}, Date.now() + 5);
		const mended = broken(e.subtitles, 'put', (key) => key === 'v1/metadata.json');
		assert.notEqual((await publish(e, machine)).status, 200);
		assert.match(await live(e), /machine words/);
		assert.equal((await get(e, 'srt')).status, 404, 'the machine version has no uploaded file');
		mended();
		await list(e);
		assert.equal((await get(e, 'srt')).status, 404);

		// Between two uploads
		await uploadFile(e, 'second file');
		const stop = broken(e.subtitles, 'put', (key) => key === 'v1/metadata.json');
		assert.notEqual((await uploadFile(e, 'third file')).status, 200);
		assert.match(await live(e), /third file/);
		assert.match((await get(e, 'srt')).text, /third file/);
		stop();
	});

	it('the release before this one never shows a text that was replaced or taken down', async () => {
		const file = (text: string) => `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;
		const e = setup();
		// What that release left: an uploaded SubRip file with its original, and a machine track beside it, and files no list names
		const track = (over: Partial<SubtitleTrack>): SubtitleTrack => ({ id: 't', language: 'ar', label: 'العربية', kind: 'subtitles', uploadedBy: 'owner', uploadedAt: '2026-11-02T00:00:00.000Z', fileSize: 1, format: 'srt', url: 'https://api.test/api/videos/v1/subtitles/ar', status: 'ready', origin: 'upload', ...over });
		const listed = [track({ id: 'mine', isDefault: true }), track({ id: 'machine', format: 'vtt', origin: 'machine', isAutoGenerated: true, storedAs: 'machine', version: 1 })];
		const s = e.subtitles.store;
		s.set('v1/ar.vtt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nOLDTEXT\n');
		s.set('v1/ar.machine.vtt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nOLDTEXT\n');
		s.set('v1/original/ar.srt', file('OLDTEXT'));
		s.set('v1/metadata.json', JSON.stringify({ videoId: 'v1', tracks: listed, dateCreated: 'x', dateModified: 'x' }));
		e.videos.store.set('v1', JSON.stringify({ ...(e.videos.read('v1') as object), subtitles: listed, hasSubtitles: true }));
		assert.match((await oldRelease(e, 'v1', 'ar')).srt!, /OLDTEXT/);

		const old = (await list(e)).find((v) => v.kind === 'upload')!;
		assert.match((await get(e, 'srt')).text, /OLDTEXT/, 'the version has the original');
		s.set('v1/ar.creator.vtt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nOLDTEXT\n');
		s.set('v1/original/ar.sbv', '0:00:01.000,0:00:02.000\nOLDTEXT\n');

		const next = await run(e, 'new words', {}, Date.now() + 5);
		assert.equal((await publish(e, next)).status, 200);
		// The old files may be there for an hour; this release never reads them
		const now = async () => [await live(e), (await get(e, 'srt')).text, (await (await readPublishedCaptionFile(e.subtitles as never, 'v1', 'ar'))?.text()) ?? '', JSON.stringify(await tracks(e))];
		assert.ok(oldPlaces(e).length);
		for (const text of await now()) assert.doesNotMatch(text, /OLDTEXT/);
		await anHourLater(e);
		const replaced = await oldRelease(e, 'v1', 'ar');
		for (const [way, text] of Object.entries(replaced)) assert.doesNotMatch(text, /OLDTEXT/, way);
		assert.match(replaced.vtt!, /new words/);

		// The old one again, then taken down: nothing of either
		assert.equal((await publish(e, old.id)).status, 200);
		assert.match((await get(e, 'srt')).text, /OLDTEXT/);
		assert.equal((await call(e, 'POST', `v1/captions/versions/${old.id}/unpublish`)).status, 200);
		s.set('v1/ar.creator.vtt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nOLDTEXT\n');
		for (const text of await now()) assert.doesNotMatch(text, /OLDTEXT|new words/);
		await e.subtitles.delete('v1/ar.creator.vtt');
		const down = await oldRelease(e, 'v1', 'ar');
		for (const [way, text] of Object.entries(down)) assert.doesNotMatch(text, /OLDTEXT|new words/, way);
		assert.deepEqual([down.metadata, down.record], ['[]', '[]']);
		assert.equal((await publish(e, old.id)).status, 200, 'and it is still a version');
		assert.match((await get(e, 'srt')).text, /OLDTEXT/);
	});

	const textKeys = (e: Env, id: string) => [...e.subtitles.store.keys()].filter((k) => k.includes(id));

	it('a deletion whose files could not be removed is finished by asking again', async () => {
		const e = setup();
		const a = await run(e, 'one');
		await publish(e, a);
		await publish(e, await run(e, 'two', {}, T0 + 1));
		assert.ok(textKeys(e, a).length >= 2);
		const mended = broken(e.subtitles, 'delete');
		await call(e, 'DELETE', `v1/captions/versions/${a}`);
		assert.ok(textKeys(e, a).length, 'storage was down');
		mended();
		assert.equal((await call(e, 'DELETE', `v1/captions/versions/${a}`)).status, 200);
		assert.deepEqual(textKeys(e, a), []);
		assert.equal((await call(e, 'DELETE', `v1/captions/versions/${a}`)).code, 'version_not_found');
		assert.equal((await call(e, 'DELETE', `v2/captions/versions/${a}`)).code, 'version_not_found');
	});

	it('or by the queue when nobody asks again; while it fails the admin sees a failed job, and its Retry finishes it', async () => {
		const e = setup();
		e.subtitles.store.set(captionDraftKey('v1', 'ar'), JSON.stringify({ v: 1, videoId: 'v1', language: 'ar', version: 1, kind: 'source', origin: 'on_device', edited: false, cues: [cue('older')], createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', updatedBy: 'owner' }));
		const [only] = await list(e);
		let mended = broken(e.subtitles, 'delete');
		assert.equal((await call(e, 'DELETE', `v1/captions/versions/${only!.id}`)).status, 200, 'it is gone for the channel');
		assert.deepEqual(await list(e), []);
		await drainJobs(e as never);
		const jobs = await listJobs(e as never, { limit: 10 } as never);
		assert.deepEqual(jobs.map((j) => [j.kind, j.status]), [['captions.finish-changes', 'failed']]);
		assert.match(jobs[0]!.lastError!, /storage is down/);
		mended();
		await retryJob(e as never, jobs[0]!.id);
		await drainJobs(e as never);
		assert.equal((await listJobs(e as never, { limit: 10 } as never))[0]!.status, 'succeeded');
		assert.deepEqual(textKeys(e, only!.id), []);
		await anHourLater(e);
		assert.deepEqual(oldPlaces(e), []);

		// A canceled run's text goes the same way, and the cron starts the job when its message was lost
		const db = versionsDb(e.asEnv);
		const id = captionVersionId(T0);
		await db.batch([...insertVersion(db, { id, video_id: 'v1', language: 'ar', kind: 'transcribe', state: 'in_progress', job_id: 'job-1', created_at: new Date(T0).toISOString() }), addJob(e, 'job-1', id, 'cancelled')]);
		await e.subtitles.put(captionVersionKey('v1', 'ar', id), '{}');
		const queue = e.ADMIN_JOBS_QUEUE.send;
		e.ADMIN_JOBS_QUEUE.send = async () => { throw new Error('queue is down'); };
		mended = broken(e.subtitles, 'delete');
		await dropRunVersion(e.asEnv, (await versionRow(e.asEnv, 'v1', id))!);
		mended();
		e.ADMIN_JOBS_QUEUE.send = queue;
		assert.equal(textKeys(e, id).length, 1);
		await finishCaptionChangesIfPending(e as never, Date.now() + 2 * 3600_000);
		await drainJobs(e as never);
		assert.deepEqual(textKeys(e, id), []);
		assert.equal(await finishCaptionChangesIfPending(e as never), null, 'nothing is left to do');
	});

	it('a video record that could not be written is written by the next read, or by the queue, and search hears of it', async () => {
		for (const by of ['read', 'queue', 'cron'] as const) {
			const e = setup();
			const [a, b] = [await run(e, 'one'), await run(e, 'two', {}, T0 + 1)];
			await publish(e, a);
			const mended = broken(e.videos, 'put');
			assert.notEqual((await publish(e, b)).status, 200, 'it is not said to be done');
			const onRecord = () => (e.videos.read('v1') as { subtitles: SubtitleTrack[] }).subtitles.map((t) => t.versionId);
			assert.deepEqual(onRecord(), [a]);
			mended();
			e.queue.messages.length = 0;
			if (by === 'cron') {
				e.ADMIN_JOBS_QUEUE.sent.length = 0;
				await versionsDb(e.asEnv).prepare('DELETE FROM admin_jobs').run();
				await finishCaptionChangesIfPending(e as never);
			}
			if (by === 'read') await list(e);
			else await drainJobs(e as never);
			assert.deepEqual(onRecord(), [b], by);
			assert.equal(e.queue.messages.filter((m: any) => m.payload?.videoId === 'v1').length, 1, by);
		}
	});

	it('the default language too', async () => {
		const e = setup();
		await publish(e, await run(e, 'one'));
		const mended = broken(e.videos, 'put');
		assert.notEqual((await call(e, 'PUT', 'v1/subtitles/ar/default')).status, 200);
		mended();
		await list(e);
		assert.deepEqual((e.videos.read('v1') as { subtitles: SubtitleTrack[] }).subtitles.map((t) => t.isDefault), [true]);
	});
});

/**
 * Runs `work` once for each storage call it makes, with `write` (what a worker of the release before does)
 * landing just before that call, and once with it landing after the last one; then `check`.
 */
async function atEveryMoment(make: () => Promise<{ e: Env; work: () => Promise<unknown> }>, write: (e: Env) => Promise<void>, check: (e: Env, when: string) => Promise<void>): Promise<number> {
	for (let at = 1; ; at++) {
		const { e, work } = await make();
		let calls = 0;
		let landed = false;
		const land = async () => {
			landed = true;
			await write(e);
		};
		const undo = (['get', 'head', 'put', 'list', 'delete'] as const).map((method) => {
			const real = (e.subtitles as any)[method].bind(e.subtitles);
			(e.subtitles as any)[method] = async (...args: unknown[]) => {
				if (!landed && ++calls === at) await land();
				return real(...args);
			};
			return () => void ((e.subtitles as any)[method] = real);
		});
		await work();
		for (const back of undo) back();
		const last = !landed;
		if (last) await land();
		await check(e, last ? 'after it' : `before storage call ${at}`);
		if (last) return at;
	}
}

describe('caption versions: what the release before writes during a rollout is never lost', () => {
	const textsOf = async (e: Env) => Promise.all((await list(e)).map(async (v) => (await call(e, 'GET', `v1/captions/versions/${v.id}`)).data.cues[0].segments[0].text as string));
	const LATE_VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nLATE UPLOAD\n';
	const LATE_SRT = '1\n00:00:01,000 --> 00:00:02,000\nLATE UPLOAD\n';
	const lateFiles = async (e: Env) => {
		await e.subtitles.put('v1/ar.creator.vtt', LATE_VTT, { customMetadata: { track: 'creator' } });
		await e.subtitles.put('v1/original/ar.srt', LATE_SRT);
	};
	/** Its last step: the track on the list (the worker may also die before it) */
	const listIt = (e: Env) => {
		const metadata = e.subtitles.read('v1/metadata.json') as { tracks: SubtitleTrack[] } | null;
		return e.subtitles.put('v1/metadata.json', JSON.stringify({ ...metadata, videoId: 'v1', tracks: [...(metadata?.tracks ?? []), { id: 'late', language: 'ar', label: 'Mine', kind: 'subtitles', uploadedBy: 'owner', uploadedAt: new Date().toISOString(), fileSize: 9, format: 'srt', url: 'x', status: 'ready', origin: 'upload', storedAs: 'creator' }] })).then(() => undefined);
	};
	/** A creator's file and a machine track of the release before, taken over by versions, and a new version */
	const world = async () => {
		const e = setup();
		const track = (over: Partial<SubtitleTrack>): SubtitleTrack => ({ id: 't', language: 'ar', label: 'العربية', kind: 'subtitles', uploadedBy: 'owner', uploadedAt: '2026-11-02T00:00:00.000Z', fileSize: 1, format: 'srt', url: 'x', status: 'ready', origin: 'upload', ...over });
		await e.subtitles.put('v1/ar.creator.vtt', LATE_VTT.replace('LATE UPLOAD', 'first upload'), { customMetadata: { track: 'creator' } });
		await e.subtitles.put('v1/original/ar.srt', LATE_SRT.replace('LATE UPLOAD', 'first upload'));
		await e.subtitles.put('v1/metadata.json', JSON.stringify({ videoId: 'v1', tracks: [track({ storedAs: 'creator', isDefault: true })], dateCreated: 'x', dateModified: 'x' }));
		await list(e);
		return { e, next: await run(e, 'new words', {}, Date.now() + 5) };
	};
	const kept = async (e: Env, when: string) => {
		await anHourLater(e);
		await anHourLater(e);
		assert.ok((await textsOf(e)).includes('LATE UPLOAD'), `${when}: the text is a version`);
		assert.ok([...e.subtitles.store].some(([k, v]) => k.startsWith('v1/versions/') && v === LATE_SRT), `${when}: with the file as it was uploaded`);
		await anHourLater(e);
		assert.deepEqual(oldPlaces(e), [], `${when}: and the old places are empty in the end`);
	};

	for (const listed of [false, true]) {
		const late = async (e: Env) => {
			await lateFiles(e);
			if (listed) await listIt(e);
		};
		const title = listed ? 'whole upload' : 'upload that never reached the list';
		it(`an older worker’s ${title}, at any moment of a publish or unpublish, becomes a version`, async () => {
			const publishing = await atEveryMoment(async () => {
				const { e, next } = await world();
				return { e, work: () => publish(e, next) };
			}, late, kept);
			const down = await atEveryMoment(async () => {
				const { e, next } = await world();
				await publish(e, next);
				return { e, work: () => call(e, 'POST', `v1/captions/versions/${next}/unpublish`) };
			}, late, kept);
			assert.ok(publishing > 10 && down > 5, `${publishing} and ${down} moments`);
		});
		it(`and at any moment of the background repair (${title})`, async () => {
			const moments = await atEveryMoment(async () => {
				const { e, next } = await world();
				const mended = broken(e.videos, 'put');
				await publish(e, next);
				mended();
				return { e, work: () => drainJobs(e as never) };
			}, late, kept);
			assert.ok(moments > 5, `${moments} moments`);
		});
	}

	it('a file written again within its hour is kept, not removed, by the job', async () => {
		const { e, next } = await world();
		await publish(e, next);
		await lateFiles(e);
		await anHourLater(e);
		assert.ok(e.subtitles.store.has('v1/ar.creator.vtt'), 'it waits its own hour');
		assert.ok((await textsOf(e)).includes('LATE UPLOAD'));
		await kept(e, 'then');
	});

	it('no request removes a file of the release before; the job does after an hour, and an hour more when that release was back', async () => {
		const { e, next } = await world();
		const removed: string[] = [];
		const real = e.subtitles.delete.bind(e.subtitles);
		e.subtitles.delete = async (keys: string | string[]) => {
			removed.push(...[keys].flat());
			return real(keys);
		};
		await publish(e, next);
		await call(e, 'POST', `v1/captions/versions/${next}/unpublish`);
		await call(e, 'DELETE', `v1/captions/versions/${next}`);
		assert.ok(removed.length && removed.every((k) => k.startsWith('v1/versions/')), removed.join());
		const start = Date.now();
		const minutes = (n: number) => finishCaptionChangesIfPending(e as never, start + n * 60_000);
		for (let m = 10; m <= 50; m += 10) assert.equal(await minutes(m), null, `${m} minutes`);
		// This release was away: its cron comes back three hours later, when workers of the other one may still run
		assert.equal(await minutes(230), null);
		for (let m = 240; m <= 280; m += 10) assert.equal(await minutes(m), null, `${m} minutes`);
		assert.equal(oldPlaces(e).length, 2);
		assert.ok(await minutes(290));
	});

	it('an older worker’s newer draft, at any moment of deleting the version made from the draft before it, is kept with its history', async () => {
		const draft = (version: number, text: string) => JSON.stringify({ v: 1, videoId: 'v1', language: 'ar', version, kind: 'source', origin: 'on_device', edited: true, cues: [cue(text)], createdAt: '2026-11-01T00:00:00.000Z', updatedAt: `2026-11-0${version}T00:00:00.000Z`, updatedBy: 'owner' });
		const save = async (e: Env) => {
			await e.subtitles.put(captionDraftVersionKey('v1', 'ar', 4), draft(4, 'EDIT PUBLISHED LATE'));
			await e.subtitles.put(captionDraftKey('v1', 'ar'), draft(5, 'NEWER EDIT'));
		};
		const moments = await atEveryMoment(async () => {
			const e = setup();
			await e.subtitles.put(captionDraftVersionKey('v1', 'ar', 1), draft(1, 'before'));
			await e.subtitles.put(captionDraftKey('v1', 'ar'), draft(3, 'older'));
			const [only] = await list(e);
			return { e, work: () => call(e, 'DELETE', `v1/captions/versions/${only!.id}`) };
		}, save, async (e, when) => {
			for (let hour = 0; hour < 3; hour++) {
				assert.deepEqual(await textsOf(e), ['NEWER EDIT'], when);
				assert.ok(e.subtitles.store.get(captionDraftVersionKey('v1', 'ar', 4))?.includes('EDIT PUBLISHED LATE'), `${when}: its history`);
				await anHourLater(e);
			}
		});
		assert.ok(moments > 3, `${moments} moments`);
	});
});

describe('caption versions: apps from before them, and the other readers', () => {
	it('a language is one, however its code is spelled', async () => {
		const e = setup();
		const [a] = [await run(e, 'published', { language: 'en-US' }), await run(e, 'newer', { language: 'en-us' }, T0 + 1)];
		await publish(e, a);
		assert.deepEqual([...(await currentCaptionKeys(e.subtitles as never, 'v1')).entries()], [['en-us', captionVersionKey('v1', 'en-US', a)]]);
		for (const language of ['en-US', 'en-us', 'EN-us']) assert.equal((await readCurrentCaptions(e.subtitles as never, 'v1', language))!.key, captionVersionKey('v1', 'en-US', a));
		await call(e, 'POST', `v1/captions/versions/${a}/unpublish`);
		assert.match(JSON.stringify((await readCurrentCaptions(e.subtitles as never, 'v1', 'en-US'))!.draft), /newer/, 'nothing published: the newest of both');
	});

	it('and nobody finds a replaced text under its other spelling', async () => {
		const e = setup();
		const [a, b] = [await run(e, 'OLD', { language: 'en-US' }), await run(e, 'new', { language: 'en-us' }, T0 + 1)];
		await publish(e, a);
		await publish(e, b);
		for (const language of ['en-US', 'en-us']) assert.match(await (await readPublishedCaptionFile(e.subtitles as never, 'v1', language))!.text(), /new/, language);
		await call(e, 'POST', `v1/captions/versions/${b}/unpublish`);
		for (const language of ['en-US', 'en-us']) assert.equal(await readPublishedCaptionFile(e.subtitles as never, 'v1', language), null, language);
	});

	it('drafts by language are the newest version viewers do not see, else the newest', async () => {
		const e = setup();
		const [a, b] = [await run(e, 'first'), await run(e, 'second', {}, T0 + 1)];
		await publish(e, b);
		const text = async () => (await call(e, 'GET', 'v1/captions/drafts/ar')).data.cues[0].segments[0].text;
		assert.equal(await text(), 'first');
		assert.equal((await call(e, 'GET', 'v1/captions/drafts')).data.drafts.length, 1);
		assert.equal((await call(e, 'PUT', 'v1/captions/drafts/ar', { baseVersion: 1, cues: [cue('first, edited')] })).status, 200);
		assert.equal((await call(e, 'POST', 'v1/captions/drafts/ar/publish', { baseVersion: 2 })).status, 200);
		assert.match(await live(e), /first, edited/);
		assert.equal(await text(), 'second');
		assert.equal((await call(e, 'DELETE', 'v1/captions/drafts/ar')).status, 200);
		assert.deepEqual((await list(e)).map((v) => v.id), [a]);
		assert.equal((await call(e, 'DELETE', 'v1/captions/drafts/ar')).code, 'version_published');
	});

	it('the channel’s current captions are what viewers see with later corrections, else the newest', async () => {
		const e = setup();
		const [a] = [await run(e, 'first'), await run(e, 'second', {}, T0 + 1)];
		const current = async () => (await readCurrentCaptions(e.subtitles as never, 'v1', 'ar'))!.draft.cues[0]!.segments[0];
		assert.deepEqual(await current(), { type: 'speech', text: 'second' });
		await publish(e, a);
		await call(e, 'PUT', `v1/captions/versions/${a}`, { baseVersion: 1, cues: [cue('first, edited')] });
		assert.deepEqual(await current(), { type: 'speech', text: 'first, edited' });
	});

	it('a video deleted for good leaves no version, and an erased person no name', async () => {
		const e = setup();
		await publish(e, await run(e, 'one', { created_by: 'ed' }));
		await run(e, 'two', {}, T0 + 1);
		await run(e, 'theirs', { video_id: 'v2', created_by: 'ed' });
		await eraseCaptionMinutes(e.SEARCH_DB as never, 'ed');
		await eraseCaptionMinutes(e.SEARCH_DB as never, 'owner');
		const people = (await versionsDb(e.asEnv).prepare('SELECT created_by, updated_by, published_by FROM caption_versions').all()).results;
		assert.ok(people.every((p) => Object.values(p as object).every((v) => v === null)));
		for (const video of ['v1', 'v2']) await versionsDb(e.asEnv).prepare("INSERT INTO caption_version_deletions (version_id, video_id, language, created_at) VALUES (?1, ?1, 'ar', '')").bind(video).run();
		for (const video of ['v1', 'v2']) await versionsDb(e.asEnv).prepare("INSERT INTO caption_old_files (object_key, video_id, language, mark, due_at, seen_at) VALUES (?1, ?1, 'ar', '', '', '')").bind(video).run();
		await deleteVideoSideRecords(e as never, 'v1');
		assert.deepEqual([...e.subtitles.store.keys()].filter((k) => k.startsWith('v1/')), []);
		for (const table of ['caption_versions', 'caption_version_counters', 'caption_version_deletions', 'caption_old_files']) {
			assert.deepEqual((await versionsDb(e.asEnv).prepare(`SELECT DISTINCT video_id FROM ${table}`).all<{ video_id: string }>()).results.map((r) => r.video_id), ['v2']);
		}
	});

	it('an erased person’s id is in no caption file or track of a video that stays; their export lists what they made', async () => {
		const e = setup();
		// From before versions: a draft they edited, one they published, a file they uploaded
		const old = { v: 1, videoId: 'v1', language: 'ar', kind: 'source', origin: 'on_device', edited: true, cues: [cue('older')], createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z', updatedBy: 'ed' };
		e.subtitles.store.set(captionDraftKey('v1', 'ar'), JSON.stringify({ ...old, version: 2 }));
		e.subtitles.store.set(captionDraftVersionKey('v1', 'ar', 1), JSON.stringify({ ...old, version: 1 }));
		const adopted = (await call(e, 'GET', 'v1/captions/versions', undefined, 'ed')).data.versions[0] as CaptionVersion;
		assert.equal((await call(e, 'PUT', `v1/captions/versions/${adopted.id}`, { baseVersion: 2, cues: [cue('edited')] }, 'ed')).status, 200);
		assert.equal((await publish(e, adopted.id, 3, 'ed')).status, 200);
		const form = new FormData();
		form.set('subtitle', '1\n00:00:01,000 --> 00:00:02,000\nuploaded\n');
		form.set('language', 'en');
		assert.equal((await call(e, 'POST', 'v1/subtitles', form, 'ed')).status, 200);
		await run(e, 'of the owner', {}, T0 + 1);

		const exported = await exportCaptionVersions(e.SEARCH_DB as never, 'ed', null);
		assert.deepEqual(exported.rows.map((r) => [r.videoId, r.language, r.kind, r.created, r.edited, r.published]).sort(), [['v1', 'ar', 'device', true, true, true], ['v1', 'en', 'upload', true, false, true]]);
		assert.equal(exported.cursor, null);

		await eraseCaptionMinutes(e.SEARCH_DB as never, 'ed');
		assert.deepEqual((await exportCaptionVersions(e.SEARCH_DB as never, 'ed', null)).rows, []);
		for (const [key, value] of [...e.subtitles.store, ...e.videos.store]) assert.doesNotMatch(value, /"ed"/, key);
		assert.equal((await list(e)).length, 3, 'the versions stay with the video');
	});

	it('the admin video page lists every version with who made it and with what; an unknown video has none', async () => {
		const e = setup();
		const id = await run(e, 'one', {});
		const read = async (video: string) => {
			const res = await adminRouter.request(`/videos/${video}/caption-versions`, { headers: { 'X-API-Key': 'internal', 'X-Admin-Actor': 'admin-1' } }, { ...e, INTERNAL_API_KEY: 'internal' } as never);
			return { status: res.status, versions: ((await res.json()) as { result?: { versions: unknown[] } }).result?.versions };
		};
		const { status, versions } = await read('v1');
		assert.equal(status, 200);
		assert.equal(versions!.length, 1);
		assert.partialDeepStrictEqual(versions![0], { id, number: 1, kind: 'transcribe', provider: 'workers-ai', model: 'm', createdById: 'owner' });
		assert.deepEqual((await read('nope')).versions, []);
	});
});
