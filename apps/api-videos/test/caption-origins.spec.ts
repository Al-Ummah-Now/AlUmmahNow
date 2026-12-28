/**
 * Where a video's captions came from (AUN-CAPTIONS): the creator's file and the machine's text are
 * versions, one of them is what viewers get. What an upload, an import, "make default", a delete and
 * the older clients' `?track=` do with them.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SubtitleMetadata, SubtitleTrack, VideoObject } from '@al-ummah/shared-types';
import { SubtitlesDelete } from '../src/endpoints/video/subtitlesDelete';
import { SubtitlesGet } from '../src/endpoints/video/subtitlesGet';
import { SubtitlesList } from '../src/endpoints/video/subtitlesList';
import { SubtitlesPendingAccept, SubtitlesPendingDismiss, SubtitlesPendingGet } from '../src/endpoints/video/subtitlesPending';
import { SubtitlesSetDefault } from '../src/endpoints/video/subtitlesSetDefault';
import { attachExistingSidecar, existingSidecarReply } from '../src/lib/admin/importExistingSidecar';
import { finishJob, requestCaptionJob, resolveTranslationSource } from '../src/lib/captions/jobs';
import { ensureVersions } from '../src/lib/captions/versionAdopt';
import { publishVersion } from '../src/lib/captions/versions';
import { resolveSuggestTranscript } from '../src/lib/shorts/suggestions';
import { storeSubtitleTrack } from '../src/lib/subtitles/store';
import { titleCaptionSource } from '../src/lib/translate/title-suggestion';
import { runWrote } from './caption-fixtures';
import { buildApp, MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ADMIN = 'admin1';
const srt = (text: string) => `1\n00:00:00,000 --> 00:00:02,000\n${text}\n`;
const OP = (c: string) => c.repeat(32);

function setup() {
	const env = {
		SEARCH_DB: new SqliteD1(),
		videos: new MemoryBucket({ v1: videoFixture({ language: 'en', duration: 60, uploadStatus: 'ready' }) }),
		channels: new MemoryBucket({ 'owner-ch': { id: 'owner-ch', userId: 'owner' } }),
		subtitles: new MemoryBucket(),
		MEDIA_PRIVATE: new MemoryBucket(),
		global_settings: new MemoryBucket(),
		queue: new MemoryQueue(),
		TRANSCODE_QUEUE: new MemoryQueue(),
		Audience: 'https://api.test',
	};
	const video = () => env.videos.read<VideoObject>('v1')!;
	const tracks = () => env.subtitles.read<SubtitleMetadata>('v1/metadata.json')?.tracks ?? [];
	const rows = () => ensureVersions(env as never, 'v1');
	/** A transcription that ended, published unless told otherwise. */
	const machine = async (text: string, opts: { publish?: boolean } = {}) => {
		const out = await requestCaptionJob(env as never, { video: video(), userId: 'owner', language: 'en', waive: true });
		assert.ok('job' in out);
		const id = await runWrote(env, out.job.id, { cues: [{ id: 'c1', startMs: 0, endMs: 2000, segments: [{ type: 'speech', text }] }] });
		await finishJob(env as never, out.job.id, { outcome: 'ready', minutesUsed: 1 }, undefined);
		if (opts.publish !== false) await publishVersion(env as never, { videoId: 'v1', id, userId: 'owner' });
		return id;
	};
	const upload = async (text: string, opts: { isDefault?: boolean; label?: string } = {}) => {
		const out = await storeSubtitleTrack(env as never, video(), { file: srt(text), language: 'en', userId: 'owner', ...opts });
		assert.equal(out.status, 'ok');
	};
	const importCaption = (text: string, operation = OP('a')) => attachExistingSidecar(env as never, video(), { caption: { language: 'en', content: srt(text) } }, operation, ADMIN);
	const app = (userId: string | null = 'owner') => buildApp((r) => {
		r.get('/videos/:videoId/subtitles', SubtitlesList);
		r.get('/videos/:videoId/subtitles/:language', SubtitlesGet);
		r.delete('/videos/:videoId/subtitles/:language', SubtitlesDelete);
		r.put('/videos/:videoId/subtitles/:language/default', SubtitlesSetDefault);
		r.get('/videos/:videoId/subtitles/:language/pending', SubtitlesPendingGet);
		r.delete('/videos/:videoId/subtitles/:language/pending', SubtitlesPendingDismiss);
		r.post('/videos/:videoId/subtitles/:language/pending/accept', SubtitlesPendingAccept);
	}, userId ? { userId } : null);
	const call = async (method: string, path: string, userId: string | null = 'owner') => {
		const res = await app(userId).request(`/videos/v1/subtitles${path}`, { method }, env as never);
		const text = await res.text();
		return { status: res.status, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() };
	};
	const live = async () => (await call('GET', '/en', null)).text;
	return { env, video, tracks, rows, machine, upload, importCaption, call, live };
}

const brief = (tracks: SubtitleTrack[]) => tracks.map((t) => [t.origin, !!t.isDefault, t.url.replace('https://api.test/api/videos/v1/subtitles/', '')]);

describe('one track per language', () => {
	it('an upload takes the place of the machine\'s, a publish the place of an upload; each stays a version', async () => {
		const s = setup();
		await s.machine('from the machine');
		assert.deepEqual(brief(s.tracks()), [['machine', false, 'en']]);
		await s.upload('from the creator');
		assert.deepEqual(brief(s.tracks()), [['upload', false, 'en']]);
		assert.match(await s.live(), /from the creator/);
		await s.machine('the machine again');
		assert.match(await s.live(), /the machine again/);
		assert.deepEqual(brief(s.video().subtitles!), brief(s.tracks()));
		assert.deepEqual(s.video().subtitleLanguages, ['en']);
		assert.deepEqual((await s.rows()).map((r) => [r.number, r.kind, Number(r.published)]), [[3, 'transcribe', 1], [2, 'upload', 0], [1, 'transcribe', 0]]);
	});

	it('an older client\'s ?track= gets what viewers get, never a version that is not published', async () => {
		const s = setup();
		await s.machine('from the machine');
		await s.upload('from the creator');
		for (const query of ['', '?track=creator', '?track=machine']) {
			const text = (await s.call('GET', `/en${query}`, null)).text;
			assert.match(text, /from the creator/, query);
			assert.ok(!text.includes('machine'), query);
		}
		assert.equal((await s.call('GET', '/en?track=other', null)).status, 400);
	});

	it('the list names a machine track by how it was made', async () => {
		const s = setup();
		await s.upload('from the creator');
		assert.deepEqual((await s.call('GET', '', null)).body.data.tracks.map((t: any) => t.label), ['English']);
		await s.machine('from the machine');
		const { tracks } = (await s.call('GET', '', null)).body.data;
		assert.deepEqual(tracks.map((t: any) => t.label), ['English (auto-generated)']);
		assert.equal(s.tracks()[0]!.label, 'English', 'the stored label stays bare');
	});

	it('suggestions and a translation read what viewers see, else the newest', async () => {
		const s = setup();
		const line = (who: string) => `${who} speaks here about patience and prayer in hardship, and about what helps a person keep going every day`;
		const read = async () => {
			const suggest = (await resolveSuggestTranscript(s.env as never, s.video()))!;
			return [(await titleCaptionSource(s.env.subtitles as never, 'v1')).excerpt.split(' ')[0], suggest.source, (await resolveTranslationSource(s.env as never, await s.rows(), 'en')).kind];
		};
		await s.machine(line('First'), { publish: false });
		assert.deepEqual(await read(), ['First', 'draft', 'transcribe']);
		await s.upload(line('Creator'));
		assert.deepEqual(await read(), ['Creator', 'published', 'upload']);
		await s.machine(line('Second'), { publish: false });
		assert.deepEqual(await read(), ['Creator', 'published', 'upload'], 'a newer version nobody published changes nothing');
	});
});

describe('default and delete', () => {
	it('the default goes with the language, whichever version viewers get', async () => {
		const s = setup();
		await s.machine('from the machine');
		assert.equal((await s.call('PUT', '/en/default')).status, 200);
		await s.upload('from the creator');
		assert.deepEqual(brief(s.tracks()), [['upload', true, 'en']]);
		assert.equal(s.video().subtitles![0]!.isDefault, true);
	});

	it('an older client\'s delete takes the captions down for viewers; the version stays', async () => {
		const s = setup();
		await s.upload('from the creator');
		assert.equal((await s.call('DELETE', '/en')).status, 200);
		assert.equal((await s.call('GET', '/en', null)).status, 404);
		assert.equal((await s.call('DELETE', '/en')).status, 404);
		assert.deepEqual([s.video().hasSubtitles, s.video().subtitleLanguages], [false, []]);
		assert.deepEqual((await s.rows()).map((r) => [r.kind, Number(r.published)]), [['upload', 0]]);
	});
});

describe('imports into a video that has captions', () => {
	it('a file that differs from the machine\'s is a version beside it: viewers keep what they see', async () => {
		const s = setup();
		await s.machine('from the machine');
		assert.equal(await s.importCaption('from the file'), 'added_beside');
		assert.equal(await s.importCaption('from the file'), 'added_beside', 'a retry answers the same');
		// Released Tools builds only accept the four older outcomes; newer ones read the extra field
		assert.deepEqual(existingSidecarReply('added_beside'), { outcome: 'added', machineTrackKept: true });
		assert.deepEqual(existingSidecarReply('pending'), { outcome: 'differs', pending: true });
		assert.deepEqual(existingSidecarReply('differs'), { outcome: 'differs' });
		assert.match(await s.live(), /from the machine/);
		assert.deepEqual((await s.rows()).map((r) => [r.kind, Number(r.published)]), [['import', 0], ['transcribe', 1]]);
		assert.equal(await s.importCaption('from the file', OP('c')), 'added_beside', 'the same file from another import is the same version');
		assert.equal((await s.rows()).length, 2);
	});

	it('a retry after the import stopped half way finishes it, with one version', async () => {
		const s = setup();
		const put = s.env.subtitles.put.bind(s.env.subtitles);
		s.env.subtitles.put = async (key, value, options) => {
			if (key.endsWith('metadata.json')) throw new Error('temporary storage failure');
			return put(key, value, options);
		};
		await assert.rejects(s.importCaption('from the file'));
		s.env.subtitles.put = put;
		assert.equal(await s.importCaption('from the file'), 'added');
		assert.deepEqual(s.tracks().map((t) => t.origin), ['upload']);
		assert.equal((await s.rows()).length, 1);
	});

	it('over the creator\'s own different captions it waits for them: nothing viewers see changes', async () => {
		const s = setup();
		await s.upload('mine');
		const before = [s.env.subtitles.store.get('v1/en.vtt'), JSON.stringify(s.tracks())];
		assert.equal(await s.importCaption('theirs'), 'pending');
		assert.equal(await s.importCaption('theirs', OP('b')), 'pending');
		assert.deepEqual([s.env.subtitles.store.get('v1/en.vtt'), JSON.stringify(s.tracks())], before);
		const waiting = (await s.call('GET', '')).body.data.pending;
		assert.deepEqual(waiting.map((p: any) => [p.language, p.format, p.cues]), [['en', 'srt', 1]]);
		assert.equal((await s.call('GET', '', null)).body.data.pending, undefined);
		assert.equal((await s.call('GET', '', 'stranger')).body.data.pending, undefined);
		assert.equal((await s.call('GET', '/en/pending')).text, srt('theirs'));
		for (const [method, path] of [['GET', '/en/pending'], ['DELETE', '/en/pending'], ['POST', '/en/pending/accept']] as const) {
			assert.equal((await s.call(method, path, 'stranger')).status, 403);
		}
	});

	it('a newer import replaces the one waiting, file included', async () => {
		const s = setup();
		await s.upload('mine');
		await s.importCaption('first');
		await s.importCaption('second', OP('b'));
		const files = [...s.env.subtitles.store.keys()].filter((k) => k.includes('/pending/'));
		assert.deepEqual(files, [`v1/pending/en/${OP('b')}.srt`]);
		assert.equal((await s.call('GET', '/en/pending')).text, srt('second'));
	});

	it('using it puts it in front of viewers, keeping the name and default; the creator\'s stays a version', async () => {
		const s = setup();
		await s.upload('mine', { label: 'English (mine)', isDefault: true });
		await s.importCaption('theirs');
		const used = await s.call('POST', '/en/pending/accept');
		assert.equal(used.status, 200);
		assert.deepEqual(s.tracks().map((t) => [t.label, t.isDefault, t.origin]), [['English (mine)', true, 'upload']]);
		assert.match(await s.live(), /theirs/);
		assert.deepEqual((await s.call('GET', '')).body.data.pending, undefined);
		assert.equal((await s.call('POST', '/en/pending/accept')).status, 404);
		assert.equal([...s.env.subtitles.store.keys()].some((k) => k.includes('/pending/')), false);
		assert.equal((await s.rows()).length, 2);
	});

	it('keeping the current track discards the import, and the same text is not offered again', async () => {
		const s = setup();
		await s.upload('mine');
		await s.importCaption('theirs');
		assert.equal((await s.call('DELETE', '/en/pending')).status, 200);
		assert.equal((await s.call('DELETE', '/en/pending')).body.code, 'pending_subtitle_not_found');
		assert.equal(await s.importCaption('theirs', OP('b')), 'differs');
		assert.equal(await s.importCaption('a third version', OP('c')), 'pending');
		assert.match(await s.live(), /mine/);
	});
});
