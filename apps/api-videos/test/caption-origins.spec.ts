/**
 * Two caption tracks per language (AUN-CAPTIONS): the creator's and the machine's, stored side by
 * side. Where each is stored, which one is picked when nobody chooses, what an import does with the
 * captions already there, and what deleting one or making it the default changes.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { captionDraftKey, type CaptionDraft, type SubtitleMetadata, type SubtitleTrack, type VideoObject } from '@al-ummah/shared-types';
import { SubtitlesDelete } from '../src/endpoints/video/subtitlesDelete';
import { SubtitlesGet } from '../src/endpoints/video/subtitlesGet';
import { SubtitlesList } from '../src/endpoints/video/subtitlesList';
import { SubtitlesPendingAccept, SubtitlesPendingDismiss, SubtitlesPendingGet } from '../src/endpoints/video/subtitlesPending';
import { SubtitlesSetDefault } from '../src/endpoints/video/subtitlesSetDefault';
import { attachExistingSidecar, existingSidecarReply } from '../src/lib/admin/importExistingSidecar';
import { publishDraft } from '../src/lib/captions/drafts';
import { resolveTranslationSource } from '../src/lib/captions/jobs';
import { resolveSuggestTranscript } from '../src/lib/shorts/suggestions';
import { storeSubtitleTrack } from '../src/lib/subtitles/store';
import { readTrackFile, writeTrackFile } from '../src/lib/subtitles/tracks';
import { titleCaptionSource } from '../src/lib/translate/title-suggestion';
import { buildApp, MemoryBucket, MemoryQueue, videoFixture } from './helpers';

const ADMIN = 'admin1';
const srt = (text: string) => `1\n00:00:00,000 --> 00:00:02,000\n${text}\n`;
const OP = (c: string) => c.repeat(32);

function draft(text: string, over: Partial<CaptionDraft> = {}): CaptionDraft {
	return {
		v: 1, videoId: 'v1', language: 'en', version: 1, kind: 'translation', sourceLanguage: 'ar', origin: 'translation', edited: false,
		cues: [{ id: 'c1', startMs: 0, endMs: 2000, segments: [{ type: 'speech', text }] }],
		createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'owner', ...over,
	};
}

function setup() {
	const env = {
		videos: new MemoryBucket({ v1: videoFixture({ language: 'en' }) }),
		channels: new MemoryBucket({ 'owner-ch': { id: 'owner-ch', userId: 'owner' } }),
		subtitles: new MemoryBucket(),
		queue: new MemoryQueue(),
		Audience: 'https://api.test',
	};
	const video = () => env.videos.read<VideoObject>('v1')!;
	const tracks = () => env.subtitles.read<SubtitleMetadata>('v1/metadata.json')?.tracks ?? [];
	const machine = async (text: string, over: Partial<CaptionDraft> = {}) => {
		env.subtitles.store.set(captionDraftKey('v1', 'en'), JSON.stringify(draft(text, over)));
		const out = await publishDraft(env.subtitles, { videoId: 'v1', language: 'en', baseVersion: 1, userId: 'owner', apiBaseUrl: 'https://api.test' });
		assert.equal(out.status, 'ok');
		await env.videos.put('v1', JSON.stringify({ ...video(), subtitles: tracks(), hasSubtitles: true, subtitleLanguages: ['en'] }));
	};
	const upload = async (text: string, isDefault = false) => {
		const out = await storeSubtitleTrack(env as never, video(), { file: srt(text), language: 'en', userId: 'owner', apiBaseUrl: 'https://api.test', isDefault });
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
	return { env, video, tracks, machine, upload, importCaption, call };
}

const brief = (tracks: SubtitleTrack[]) => tracks.map((t) => [t.origin, t.storedAs ?? 'plain', !!t.isDefault, t.url.replace('https://api.test/api/videos/v1/subtitles/', '')]);

describe('where a language\'s two tracks are stored', () => {
	it('the first keeps the plain key and URL; the second goes beside it, whichever comes first', async () => {
		const a = setup();
		await a.machine('from the machine');
		assert.deepEqual(brief(a.tracks()), [['machine', 'plain', false, 'en']]);
		await a.upload('from the creator');
		assert.deepEqual(brief(a.tracks()), [['upload', 'creator', false, 'en?track=creator'], ['machine', 'plain', false, 'en?track=machine']]);
		assert.match(a.env.subtitles.store.get('v1/en.vtt')!, /from the machine/);
		assert.match(a.env.subtitles.store.get('v1/en.creator.vtt')!, /from the creator/);

		const b = setup();
		await b.upload('from the creator');
		await b.machine('from the machine');
		assert.deepEqual(brief(b.tracks()), [['upload', 'plain', false, 'en?track=creator'], ['machine', 'machine', false, 'en?track=machine']]);
		for (const s of [a, b]) {
			assert.deepEqual(s.video().subtitleLanguages, ['en']);
			assert.match(await (await readTrackFile(s.env.subtitles, 'v1', 'en')).text(), /from the creator/);
		}
	});

	it('writing a track again replaces only that track, in its place', async () => {
		const s = setup();
		await s.machine('machine 1');
		await s.upload('creator 1');
		await s.machine('machine 2');
		await s.upload('creator 2');
		assert.equal(s.tracks().length, 2);
		assert.match(s.env.subtitles.store.get('v1/en.vtt')!, /machine 2/);
		assert.match(s.env.subtitles.store.get('v1/en.creator.vtt')!, /creator 2/);
		assert.equal(s.env.subtitles.store.has('v1/en.machine.vtt'), false);
	});

	it('a publish and an upload writing at the same moment do not overwrite each other', async () => {
		const bucket = new MemoryBucket();
		await writeTrackFile(bucket, 'v1', 'en', 'machine', 'machine');
		assert.deepEqual(await writeTrackFile(bucket, 'v1', 'en', 'creator', 'creator'), { storedAs: 'creator' });
		assert.equal(bucket.store.get('v1/en.vtt'), 'machine');
		// A leftover file that no track lists and nobody claims is replaced, as before
		const leftover = new MemoryBucket();
		await leftover.put('v1/en.vtt', 'old');
		assert.deepEqual(await writeTrackFile(leftover, 'v1', 'en', 'machine', 'machine'), {});
		assert.equal(leftover.store.get('v1/en.vtt'), 'machine');
	});

	it('a track from before origins were stored counts as the creator\'s and keeps its key', async () => {
		const s = setup();
		await s.env.subtitles.put('v1/en.vtt', 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nold upload\n');
		await s.env.subtitles.put('v1/metadata.json', JSON.stringify({ videoId: 'v1', tracks: [{ id: 't', language: 'en', label: 'English', status: 'ready', format: 'srt', url: 'https://api.test/api/videos/v1/subtitles/en' }], dateCreated: 'x', dateModified: 'x' }));
		await s.machine('from the machine');
		assert.match(s.env.subtitles.store.get('v1/en.vtt')!, /old upload/);
		assert.deepEqual(brief(s.tracks()), [[undefined, 'plain', false, 'en?track=creator'], ['machine', 'machine', false, 'en?track=machine']]);
	});
});

describe('which track is used', () => {
	it('the plain URL and downloads of a language give the creator\'s; each track has its own URL', async () => {
		const s = setup();
		await s.machine('from the machine');
		await s.upload('from the creator');
		assert.match((await s.call('GET', '/en', null)).text, /from the creator/);
		assert.match((await s.call('GET', '/en?track=creator', null)).text, /from the creator/);
		assert.match((await s.call('GET', '/en?track=machine', null)).text, /from the machine/);
		assert.equal((await s.call('GET', '/en?track=machine&format=srt', null)).status, 404);
		assert.equal((await s.call('GET', '/en?track=other', null)).status, 400);
	});

	it('the list puts the creator\'s first and names the machine one by how it was made', async () => {
		const s = setup();
		await s.machine('from the machine');
		await s.upload('from the creator');
		const { tracks } = (await s.call('GET', '', null)).body.data;
		assert.deepEqual(tracks.map((t: any) => t.label), ['English', 'English (auto-translated)']);
		assert.deepEqual(tracks[1].labelLocalized, { en: 'English (auto-translated)', ar: 'English (ترجمة آلية)' });
		await s.machine('from the machine', { kind: 'source', origin: 'transcription', sourceLanguage: undefined });
		assert.equal((await s.call('GET', '', null)).body.data.tracks[1].label, 'English (auto-generated)');
		// The stored label stays bare
		assert.equal(s.tracks()[1]!.label, 'English');
	});

	it('Short suggestions and title suggestions read the creator\'s; a translation still starts from the draft, then the creator\'s', async () => {
		const s = setup();
		const line = (who: string) => `${who} speaks here about patience and prayer in hardship, and about what helps a person keep going every day`;
		await s.machine(line('Machine'), { kind: 'source', origin: 'transcription', sourceLanguage: undefined });
		assert.equal((await resolveSuggestTranscript(s.env as never, s.video()))!.source, 'draft');
		assert.match((await titleCaptionSource(s.env.subtitles as never, 'v1')).excerpt, /Machine/);
		await s.upload(line('Creator'));
		const transcript = (await resolveSuggestTranscript(s.env as never, s.video()))!;
		assert.deepEqual([transcript.source, transcript.key], ['published', 'v1/en.creator.vtt']);
		assert.match((await titleCaptionSource(s.env.subtitles as never, 'v1')).excerpt, /Creator/);
		assert.equal((await resolveTranslationSource(s.env as never, 'v1', 'en')).source, 'draft');
		await s.env.subtitles.delete(captionDraftKey('v1', 'en'));
		const source = await resolveTranslationSource(s.env as never, 'v1', 'en');
		assert.match((source as { vtt: string }).vtt, /Creator/);
	});
});

describe('default and delete', () => {
	it('a creator\'s track takes the default over from the machine\'s; either can be made the default', async () => {
		const s = setup();
		await s.machine('from the machine');
		await s.call('PUT', '/en/default');
		assert.equal(s.tracks()[0]!.isDefault, true);
		await s.upload('from the creator');
		assert.deepEqual(s.tracks().map((t) => t.isDefault), [true, false]);
		assert.equal((await s.call('PUT', '/en/default?track=machine')).status, 200);
		assert.deepEqual(s.tracks().map((t) => t.isDefault), [false, true]);
		assert.deepEqual(s.video().subtitles!.map((t) => t.isDefault), [false, true]);
		// Replacing the creator's file later does not undo that choice
		await s.upload('from the creator, fixed');
		assert.deepEqual(s.tracks().map((t) => t.isDefault), [false, true]);
		assert.equal((await s.call('PUT', '/en/default')).status, 200);
		assert.deepEqual(s.tracks().map((t) => t.isDefault), [true, false]);
	});

	it('deletes the one named, and refuses to guess while there are two', async () => {
		const s = setup();
		await s.machine('from the machine');
		await s.upload('from the creator', true);
		const which = await s.call('DELETE', '/en');
		assert.deepEqual([which.status, which.body.code], [409, 'subtitle_track_required']);
		assert.equal(s.tracks().length, 2);

		assert.equal((await s.call('DELETE', '/en?track=creator')).status, 200);
		assert.deepEqual(brief(s.tracks()), [['machine', 'plain', true, 'en']]);
		assert.equal(s.env.subtitles.store.has('v1/en.creator.vtt'), false);
		assert.equal(s.env.subtitles.store.has('v1/original/en.srt'), false);
		assert.match((await s.call('GET', '/en', null)).text, /from the machine/);
		assert.equal((await s.call('DELETE', '/en?track=creator')).status, 404);
		assert.equal((await s.call('DELETE', '/en')).status, 200);
		assert.deepEqual([s.video().hasSubtitles, s.video().subtitleLanguages], [false, []]);
	});

	it('deleting the machine track keeps the creator\'s file and the original they uploaded', async () => {
		const s = setup();
		await s.upload('from the creator');
		await s.machine('from the machine');
		assert.equal((await s.call('DELETE', '/en?track=machine')).status, 200);
		assert.deepEqual(brief(s.tracks()), [['upload', 'plain', false, 'en']]);
		assert.equal(s.env.subtitles.store.has('v1/original/en.srt'), true);
		assert.equal(s.env.subtitles.store.has('v1/en.machine.vtt'), false);
	});
});

describe('imports into a video that has captions', () => {
	it('a file that differs from a machine track is added beside it as the creator\'s', async () => {
		const s = setup();
		await s.machine('from the machine');
		assert.equal(await s.importCaption('from the file'), 'added_beside');
		assert.equal(await s.importCaption('from the file'), 'added_beside', 'a retry answers the same');
		// Released Tools builds only accept the four older outcomes; newer ones read the extra field
		assert.deepEqual(existingSidecarReply('added_beside'), { outcome: 'added', machineTrackKept: true });
		assert.deepEqual(existingSidecarReply('pending'), { outcome: 'differs', pending: true });
		assert.deepEqual(existingSidecarReply('differs'), { outcome: 'differs' });
		assert.deepEqual(brief(s.tracks()), [['upload', 'creator', false, 'en?track=creator'], ['machine', 'plain', false, 'en?track=machine']]);
		assert.deepEqual(brief(s.video().subtitles!), brief(s.tracks()));
		assert.match((await s.call('GET', '/en', null)).text, /from the file/);
		assert.equal(await s.importCaption('from the file', OP('b')), 'unchanged');
		assert.equal(await s.importCaption('from the machine', OP('c')), 'pending', 'compared with the creator\'s track once there is one');
	});

	it('a file with the machine track\'s own text adds nothing', async () => {
		const s = setup();
		await s.importCaption('same words');
		const [track] = s.tracks();
		await s.env.subtitles.put('v1/metadata.json', JSON.stringify({ videoId: 'v1', tracks: [{ ...track, origin: 'machine', isAutoGenerated: true }] }));
		assert.equal(await s.importCaption('same words', OP('b')), 'unchanged');
		assert.equal(s.tracks().length, 1);
	});

	it('a retry after the import stopped between its file and the list finishes it', async () => {
		const s = setup();
		await s.machine('from the machine');
		const put = s.env.subtitles.put.bind(s.env.subtitles);
		s.env.subtitles.put = async (key, value, options) => {
			if (key.endsWith('metadata.json')) throw new Error('temporary storage failure');
			return put(key, value, options);
		};
		await assert.rejects(s.importCaption('from the file'));
		s.env.subtitles.put = put;
		assert.equal(await s.importCaption('from the file', OP('b')), 'added_beside');
		assert.deepEqual(s.tracks().map((t) => t.origin), ['upload', 'machine']);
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

	it('using it replaces the creator\'s track, keeping its name, default and the machine track', async () => {
		const s = setup();
		await s.machine('from the machine');
		await storeSubtitleTrack(s.env as never, s.video(), { file: srt('mine'), language: 'en', label: 'English (mine)', isDefault: true, userId: 'owner', apiBaseUrl: 'https://api.test' });
		await s.importCaption('theirs');
		const used = await s.call('POST', '/en/pending/accept');
		assert.equal(used.status, 200);
		assert.deepEqual(s.tracks().map((t) => [t.label, t.isDefault, t.origin]), [['English (mine)', true, 'upload'], ['English', false, 'machine']]);
		assert.match((await s.call('GET', '/en', null)).text, /theirs/);
		assert.deepEqual((await s.call('GET', '')).body.data.pending, undefined);
		assert.equal((await s.call('POST', '/en/pending/accept')).status, 404);
		assert.equal([...s.env.subtitles.store.keys()].some((k) => k.includes('/pending/')), false);
	});

	it('keeping the current track discards the import, and the same text is not offered again', async () => {
		const s = setup();
		await s.upload('mine');
		await s.importCaption('theirs');
		assert.equal((await s.call('DELETE', '/en/pending')).status, 200);
		assert.equal((await s.call('DELETE', '/en/pending')).body.code, 'pending_subtitle_not_found');
		assert.equal(await s.importCaption('theirs', OP('b')), 'differs');
		assert.equal(await s.importCaption('a third version', OP('c')), 'pending');
		assert.match(s.env.subtitles.store.get('v1/en.vtt')!, /mine/);
	});
});
