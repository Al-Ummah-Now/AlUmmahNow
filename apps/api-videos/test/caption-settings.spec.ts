/**
 * Captions & translation settings (shared-types caption-settings.ts; search migration 0149): one D1
 * row per setting with who and when, each value's source, strict checks, the old settings file as a
 * fallback, the per-video language cap and offered languages on every path, the budget's daily
 * share in the payloads, automatic transcription (with language detection) and automatic
 * translation. No AI: queues are fakes.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MessageType, captionDraftKey, type CaptionDraft, type VideoObject } from '@al-ummah/shared-types';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import {
	AUTO_CAPTIONS_REQUESTER,
	CaptionJobHttpError,
	adoptDetectedLanguage,
	onAudioReport,
	readCaptionSettingsWithSources,
	requestTranslationJob,
	writeCaptionSettings,
	captionBudgetGrew,
	captionBudgetResumeRun,
	saveCaptionSettingsAndResume,
	type CaptionJobsEnv,
} from '../src/lib/captions/jobs';
import { autoTranscribe, autoTranslate } from '../src/lib/captions/auto';
import { SqliteD1 } from './search-sqlite-d1';

const NOV = new Date('2026-11-14T12:00:00.000Z');

function bucket(objects: Record<string, string> = {}) {
	return {
		objects,
		async get(key: string) {
			return key in objects ? { text: async () => objects[key], uploaded: NOV } : null;
		},
		async put(key: string, value: string) {
			objects[key] = value;
		},
		async head(key: string) {
			return key in objects ? {} : null;
		},
		async list({ prefix }: { prefix: string }) {
			return { objects: Object.keys(objects).filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false };
		},
		async delete(keys: string | string[]) {
			for (const k of [keys].flat()) delete objects[k];
		},
	};
}
function queue() {
	const sent: Array<{ type: MessageType; payload: Record<string, unknown> }> = [];
	return { sent, async send(m: never) { sent.push(m); } };
}

const video = (over: Partial<VideoObject> = {}): VideoObject =>
	({ id: 'v1', userId: 'alice', channelId: 'c1', title: 'A talk', duration: 125, uploadStatus: 'ready', ...over }) as VideoObject;

const source = (language = 'ar'): CaptionDraft => ({
	v: 1, videoId: 'v1', language, version: 1, kind: 'source', origin: 'transcription', edited: false,
	cues: [{ id: 'c1', startMs: 0, endMs: 4000, segments: [{ type: 'speech', text: 'بسم الله' }] }],
	createdAt: NOV.toISOString(), updatedAt: NOV.toISOString(), updatedBy: 'alice',
});

const realFetch = globalThis.fetch;
let reports: Array<{ events?: Array<{ action?: { key?: string } }> }> = [];
beforeEach(() => {
	reports = [];
	globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
		reports.push(JSON.parse(String(init?.body ?? '{}')));
		return new Response('{}');
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

async function setup(drafts: Record<string, string> = {}) {
	const d1 = new SqliteD1() as unknown as D1Database;
	await saveTier(d1, 'captions', { name: 'Captions', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, captionMinutesMonth: 100 }, 'admin-1', { create: true });
	await assignTier(d1, 'alice', 'captions', 'admin-1');
	const env = {
		SEARCH_DB: d1,
		MEDIA_PRIVATE: bucket(),
		subtitles: bucket(drafts),
		global_settings: bucket(),
		queue: queue(),
		TRANSCODE_QUEUE: queue(),
		ERRORS_INGEST_URL: 'https://admin.example/internal/errors',
		INTERNAL_API_KEY: 'k',
	};
	return { env, d1, asEnv: env as unknown as CaptionJobsEnv };
}

describe('caption settings store', () => {
	it('defaults everywhere, then one row per changed setting with who and when; untouched fields stay default', async () => {
		const { asEnv, d1 } = await setup();
		const before = await readCaptionSettingsWithSources(asEnv);
		assert.equal(before.settings.model, '@cf/openai/whisper-large-v3-turbo');
		assert.equal(before.settings.budgetDailyShare, 30);
		assert.equal(before.settings.translation.maxLanguagesPerVideo, 10);
		assert.equal(before.settings.transcription.autoTranscribe, false);
		assert.deepEqual(before.sources.monthlyBudgetUsd, { kind: 'default' });

		// The page sends the whole form: only what changed is stored
		await writeCaptionSettings(asEnv, { ...before.settings, monthlyBudgetUsd: 50, budgetDailyShare: null }, 'usr_admin1', NOV);
		const rows = await d1.prepare('SELECT path, value, updated_by FROM caption_settings ORDER BY path').all<{ path: string; value: string; updated_by: string }>();
		assert.deepEqual(rows.results.map((r) => [r.path, r.value, r.updated_by]), [['budgetDailyShare', 'null', 'usr_admin1'], ['monthlyBudgetUsd', '50', 'usr_admin1']]);
		const after = await readCaptionSettingsWithSources(asEnv);
		assert.equal(after.settings.monthlyBudgetUsd, 50);
		assert.equal(after.settings.budgetDailyShare, null);
		assert.deepEqual(after.sources.monthlyBudgetUsd, { kind: 'admin', by: 'usr_admin1', at: NOV.toISOString() });
		assert.deepEqual(after.sources['translation.model'], { kind: 'default' });
	});

	it('refuses an invalid value with the field and the reason, and saves nothing', async () => {
		const { asEnv, d1 } = await setup();
		for (const [patch, field] of [
			[{ model: '@cf/meta/llama-3' }, 'model'],
			[{ budgetDailyShare: 0 }, 'budgetDailyShare'],
			[{ translation: { maxLanguagesPerVideo: 99 } }, 'translation.maxLanguagesPerVideo'],
			[{ translation: { languages: [{ code: 'xx', auto: true }] } }, 'translation.languages'],
			[{ translation: { languages: [{ code: 'en', auto: true }, { code: 'en', auto: false }] } }, 'translation.languages'],
			[{ transcription: { sourceLanguage: 'klingon' } }, 'transcription.sourceLanguage'],
			[{ monthlyBudgetUsd: 1, translation: { fallbackModel: '@cf/deepseek-ai/deepseek-v4.1-flash-1017' } }, 'translation.fallbackModel'],
		] as const) {
			await assert.rejects(writeCaptionSettings(asEnv, patch, 'usr_admin1'), (e: unknown) => e instanceof CaptionJobHttpError && e.status === 400 && e.extra.field === field, JSON.stringify(patch));
		}
		assert.equal((await d1.prepare('SELECT COUNT(*) AS n FROM caption_settings').first<{ n: number }>())?.n, 0);
	});

	it('still reads the old settings file (shown as such) until an admin saves the value here', async () => {
		const { env, asEnv, d1 } = await setup();
		env.global_settings.objects['captions/settings.json'] = JSON.stringify({ monthlyBudgetUsd: 70, translation: { deepl: true } });
		const read = await readCaptionSettingsWithSources(asEnv);
		assert.equal(read.settings.monthlyBudgetUsd, 70);
		assert.deepEqual(read.sources.monthlyBudgetUsd, { kind: 'legacy', at: NOV.toISOString() });
		// Saving the same value moves it here, with who saved it
		await writeCaptionSettings(asEnv, { monthlyBudgetUsd: 70 }, 'usr_admin2', NOV);
		assert.equal((await d1.prepare("SELECT updated_by FROM caption_settings WHERE path = 'monthlyBudgetUsd'").first<{ updated_by: string }>())?.updated_by, 'usr_admin2');
	});

	it('a job carries the budget spec; with no daily limit its day allowance is the month', async () => {
		const { env, asEnv } = await setup({ [captionDraftKey('v1', 'ar')]: JSON.stringify(source()) });
		await writeCaptionSettings(asEnv, { monthlyBudgetUsd: 60 }, 'usr_admin1');
		await requestTranslationJob(asEnv, { video: video(), userId: 'alice', sourceLanguage: 'ar', language: 'en', replace: false }, NOV);
		assert.equal(env.queue.sent[0]!.payload.dailyBudgetUsd, 2);
		assert.deepEqual(env.queue.sent[0]!.payload.budget, { monthlyBudgetUsd: 60, dailyShare: 30 });
		await writeCaptionSettings(asEnv, { budgetDailyShare: null }, 'usr_admin1');
		await requestTranslationJob(asEnv, { video: video(), userId: 'alice', sourceLanguage: 'ar', language: 'fr', replace: false }, NOV);
		assert.equal(env.queue.sent[1]!.payload.dailyBudgetUsd, 60);
		assert.deepEqual(env.queue.sent[1]!.payload.budget, { monthlyBudgetUsd: 60, dailyShare: null });
	});
});

describe('translation languages and the per-video cap', () => {
	it('refuses a language the admin does not offer, and a language past the cap', async () => {
		const { asEnv } = await setup({ [captionDraftKey('v1', 'ar')]: JSON.stringify(source()) });
		await writeCaptionSettings(asEnv, { translation: { languages: [{ code: 'en', auto: false }, { code: 'fr', auto: false }, { code: 'ur', auto: false }], maxLanguagesPerVideo: 2 } }, 'usr_admin1');
		const ask = (language: string) => requestTranslationJob(asEnv, { video: video(), userId: 'alice', sourceLanguage: 'ar', language, replace: false }, NOV);
		await assert.rejects(ask('de'), (e: unknown) => e instanceof CaptionJobHttpError && e.code === 'language_not_offered');
		assert.ok('job' in (await ask('en')));
		assert.ok('job' in (await ask('fr')));
		await assert.rejects(ask('ur'), (e: unknown) => e instanceof CaptionJobHttpError && e.status === 409 && e.code === 'language_cap' && e.extra.max === 2);
		// A language the video already has is not a new one
		assert.ok('job' in (await ask('en')));
	});
});

describe('a larger caption budget wakes the jobs waiting for it', () => {
	const waitingJob = async (d1: D1Database, id: string) =>
		d1
			.prepare(
				`INSERT INTO caption_jobs (id, idempotency_key, video_id, channel_id, subject_id, requested_by, kind, language, replace_draft, provider, model, status, minutes_reserved, waived, attempts, created_at, updated_at)
				 VALUES (?, ?, 'v1', 'c1', 'alice', 'usr_admin', 'translate', 'en', 0, 'workers-ai', 'm', 'waiting_budget', 0, 1, 1, 'now', 'now')`,
			)
			.bind(id, `${id}-key`)
			.run();
	const resumes = (env: Awaited<ReturnType<typeof setup>>['env']) => env.queue.sent.filter((m) => m.type === MessageType.CaptionBudgetResume);

	it('raising the budget queues one wake and says how many wait; lowering or leaving it does nothing', async () => {
		const { env, asEnv, d1 } = await setup();
		await waitingJob(d1, 'w1');
		await waitingJob(d1, 'w2');
		// $100 a month → $150: a larger daily allowance
		const raised = await saveCaptionSettingsAndResume(asEnv, { monthlyBudgetUsd: 150 }, 'usr_admin1', undefined, NOV);
		assert.ok(raised.resume?.id);
		assert.deepEqual(raised.resume, { id: raised.resume.id, waiting: 2, queued: true });
		assert.equal(resumes(env).length, 1);
		assert.deepEqual(resumes(env)[0]!.payload, { reason: 'settings', round: 0, requestedAt: NOV.toISOString(), runId: raised.resume.id });
		// The wake is recorded: queued until the processor's first round writes what it started
		assert.deepEqual(await captionBudgetResumeRun(asEnv, raised.resume.id), {
			id: raised.resume.id,
			state: 'queued',
			waiting: 2,
			started: 0,
			stillWaiting: null,
			rounds: 0,
			requestedAt: NOV.toISOString(),
			updatedAt: NOV.toISOString(),
		});
		assert.equal(await captionBudgetResumeRun(asEnv, crypto.randomUUID()), null);
		// Lower, or the same again: nothing
		assert.equal((await saveCaptionSettingsAndResume(asEnv, { monthlyBudgetUsd: 120 }, 'usr_admin1', undefined, NOV)).resume, null);
		assert.equal((await saveCaptionSettingsAndResume(asEnv, { monthlyBudgetUsd: 120 }, 'usr_admin1', undefined, NOV)).resume, null);
		// A change that is not the budget: nothing
		assert.equal((await saveCaptionSettingsAndResume(asEnv, { translation: { maxLanguagesPerVideo: 3 } }, 'usr_admin1', undefined, NOV)).resume, null);
		assert.equal(resumes(env).length, 1);
	});

	it('nothing waiting: nothing is queued', async () => {
		const { env, asEnv } = await setup();
		assert.equal((await saveCaptionSettingsAndResume(asEnv, { monthlyBudgetUsd: 500 }, 'usr_admin1', undefined, NOV)).resume, null);
		assert.equal(resumes(env).length, 0);
	});

	it('a wake that cannot be queued flags the admin with a Retry; the settings are saved', async () => {
		const { env, asEnv, d1 } = await setup();
		await waitingJob(d1, 'w1');
		env.queue.send = async () => {
			throw new Error('queue down');
		};
		const out = await saveCaptionSettingsAndResume(asEnv, { monthlyBudgetUsd: 150 }, 'usr_admin1', undefined, NOV);
		assert.equal(out.settings.monthlyBudgetUsd, 150);
		assert.deepEqual(out.resume, { id: null, waiting: 1, queued: false });
		await new Promise((r) => setTimeout(r, 0));
		const event = reports.flatMap((r) => r.events ?? []).find((e) => e.action?.key === 'caption-budget-resume') as { action: { retry?: { path?: string } } } | undefined;
		assert.equal(event?.action.retry?.path, '/internal/captions/budget/resume');
	});

	it('what counts as more budget', () => {
		const at = (monthlyBudgetUsd: number, budgetDailyShare: number | null) => ({ monthlyBudgetUsd, budgetDailyShare });
		assert.equal(captionBudgetGrew(at(100, 30), at(150, 30)), true, 'a larger month');
		assert.equal(captionBudgetGrew(at(100, 30), at(100, 20)), true, 'a larger daily share');
		assert.equal(captionBudgetGrew(at(100, 30), at(100, null)), true, 'no daily limit');
		assert.equal(captionBudgetGrew(at(100, null), at(100, 30)), true, 'back to a daily limit (another period)');
		assert.equal(captionBudgetGrew(at(100, null), at(150, null)), true);
		assert.equal(captionBudgetGrew(at(100, 30), at(100, 30)), false);
		assert.equal(captionBudgetGrew(at(100, 30), at(90, 30)), false);
		assert.equal(captionBudgetGrew(at(100, 30), at(100, 60)), false);
	});
});

describe('automatic captions', () => {
	it('off by default: nothing starts when a video is ready', async () => {
		const { env, asEnv } = await setup();
		assert.equal(await autoTranscribe(asEnv, video(), undefined), 'off');
		assert.equal(env.TRANSCODE_QUEUE.sent.length, 0);
	});

	it('on: a platform-paid job, auto-detect on the first chunk, skipped when too long or captioned', async () => {
		const { env, asEnv, d1 } = await setup();
		await writeCaptionSettings(asEnv, { transcription: { autoTranscribe: true, maxVideoMinutes: 10 } }, 'usr_admin1');
		assert.equal(await autoTranscribe(asEnv, video({ duration: 11 * 60 }), undefined), 'skipped', 'longer than the limit');
		assert.equal(await autoTranscribe(asEnv, video({ id: 'v2', hasSubtitles: true }), undefined), 'skipped', 'has captions');
		assert.equal(await autoTranscribe(asEnv, video({ language: 'en' }), undefined), 'started');
		const row = await d1.prepare('SELECT id, requested_by, waived, language, origin FROM caption_jobs').first<{ id: string; requested_by: string; waived: number; language: string; origin: string }>();
		assert.equal(row?.requested_by, AUTO_CAPTIONS_REQUESTER);
		assert.equal(row?.origin, 'auto', 'behind the jobs people start');
		assert.equal(row?.waived, 1, 'no caption minutes');
		assert.equal(row?.language, 'en', 'starts from the creator’s language');
		// The audio is extracted, then the job runs with detection on its first chunk
		await onAudioReport(asEnv, row!.id, { ok: true, manifestKey: `captions-work/${row!.id}/manifest.json` }, 'A talk', undefined, NOV);
		const msg = env.queue.sent.find((m) => m.type === MessageType.CaptionJob)!;
		assert.equal(msg.payload.detectLanguage, true);

		// Whisper heard Arabic: the job takes it
		assert.equal(await adoptDetectedLanguage(asEnv, row!.id, 'ar', NOV), true);
		assert.equal((await d1.prepare('SELECT language FROM caption_jobs WHERE id = ?').bind(row!.id).first<{ language: string }>())?.language, 'ar');
	});

	it('no length limit by default: a 40-hour video is transcribed automatically; an admin may still set one, or clear it', async () => {
		const { env, asEnv } = await setup();
		await writeCaptionSettings(asEnv, { transcription: { autoTranscribe: true } }, 'usr_admin1');
		assert.equal((await readCaptionSettingsWithSources(asEnv)).settings.transcription.maxVideoMinutes, null);
		assert.equal(await autoTranscribe(asEnv, video({ duration: 40 * 3600 }), undefined), 'started');
		assert.equal(env.TRANSCODE_QUEUE.sent.length, 1);
		// Any whole number of minutes, however large; never 0
		await writeCaptionSettings(asEnv, { transcription: { maxVideoMinutes: 100_000 } }, 'usr_admin1');
		await assert.rejects(writeCaptionSettings(asEnv, { transcription: { maxVideoMinutes: 0 } }, 'usr_admin1'), (e: CaptionJobHttpError) => e.code === 'invalid_setting');
		await writeCaptionSettings(asEnv, { transcription: { maxVideoMinutes: 60 } }, 'usr_admin1');
		assert.equal(await autoTranscribe(asEnv, video({ id: 'v2', duration: 2 * 3600 }), undefined), 'skipped', 'longer than the admin’s limit');
		await writeCaptionSettings(asEnv, { transcription: { maxVideoMinutes: null } }, 'usr_admin1');
		assert.equal((await readCaptionSettingsWithSources(asEnv)).settings.transcription.maxVideoMinutes, null, 'cleared: stored as no limit');
		assert.equal(await autoTranscribe(asEnv, video({ id: 'v2', duration: 2 * 3600 }), undefined), 'started');
	});

	it('a fixed language never asks Whisper to detect; an unsupported detected language cancels the job', async () => {
		const { env, asEnv, d1 } = await setup();
		await writeCaptionSettings(asEnv, { transcription: { autoTranscribe: true, sourceLanguage: 'ur' } }, 'usr_admin1');
		assert.equal(await autoTranscribe(asEnv, video(), undefined), 'started');
		const row = await d1.prepare('SELECT id, language FROM caption_jobs').first<{ id: string; language: string }>();
		assert.equal(row?.language, 'ur');
		await onAudioReport(asEnv, row!.id, { ok: true, manifestKey: `captions-work/${row!.id}/manifest.json` }, 'A talk', undefined, NOV);
		assert.equal(env.queue.sent.find((m) => m.type === MessageType.CaptionJob)!.payload.detectLanguage, undefined);
		assert.equal(await adoptDetectedLanguage(asEnv, row!.id, 'xx', NOV), false);
		assert.equal((await d1.prepare('SELECT status FROM caption_jobs WHERE id = ?').bind(row!.id).first<{ status: string }>())?.status, 'cancelled');
	});

	it('a ready transcript is translated into the automatic languages only, within the cap', async () => {
		const { env, asEnv, d1 } = await setup({ [captionDraftKey('v1', 'ar')]: JSON.stringify(source()) });
		await writeCaptionSettings(
			asEnv,
			{ translation: { languages: [{ code: 'en', auto: true }, { code: 'fr', auto: false }, { code: 'ur', auto: true }, { code: 'de', auto: true }], maxLanguagesPerVideo: 2 } },
			'usr_admin1',
		);
		const started = await autoTranslate(asEnv, video(), 'ar', undefined);
		assert.deepEqual(started, ['en', 'ur']);
		const rows = await d1.prepare("SELECT language, waived, requested_by, origin FROM caption_jobs WHERE kind = 'translate' ORDER BY language").all<{ language: string; waived: number; requested_by: string; origin: string }>();
		assert.deepEqual(rows.results.map((r) => [r.language, r.waived, r.requested_by, r.origin]), [['en', 1, AUTO_CAPTIONS_REQUESTER, 'auto'], ['ur', 1, AUTO_CAPTIONS_REQUESTER, 'auto']]);
		assert.equal(env.queue.sent.filter((m) => m.type === MessageType.CaptionTranslate).length, 2);
		// Nothing more fits: no failure is flagged
		assert.deepEqual(await autoTranslate(asEnv, video(), 'ar', undefined), []);
		assert.equal(reports.flatMap((r) => r.events ?? []).length, 0, 'resolves only, never a needs-action event');
	});
});
