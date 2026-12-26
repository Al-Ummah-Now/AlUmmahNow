/**
 * Suggested Shorts (AUN-SHORTS-SUGGEST §7): the queued job against the real D1 schemas (SEARCH_DB
 * from api-videos, REPORTS_DB from admin-api, node:sqlite) with a MOCKED Workers AI binding and
 * in-memory R2 buckets. No model is called.
 */
import { join } from 'path';
import { createLogger } from '@al-ummah/logger';
import { MessageType, shortsAudioProfileKey, type AudioProfile, type CaptionCue, type CaptionDraft, type ShortsSuggestPayload } from '@al-ummah/shared-types';
import { DEFAULT_SHORTS_SUGGEST_DAILY_NEURON_CAP, RANK_SYSTEM_PROMPT, SHORTS_MAX_CONTINUATIONS, SHORTS_SUGGEST_MODEL, handleShortsSuggest, shortsProgressKey, runNeuronCap, windowPromptText, type ShortsSuggestEnv } from '../shorts/suggest';
import { isShortsSuggestMessage, processShortsSuggestMessages, type ShortsSuggestQueueMessage } from '../shorts/queue';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const SEARCH_MIGRATIONS_DIR = join(__dirname, '..', '..', '..', 'api-videos', 'migrations', 'search');
const logger = createLogger('processor-test', { logLevel: 'error' });
const NOW = Date.parse('2026-12-08T12:00:00Z');
const DAY = '2026-12-08';
const RUN = '0b6f3c1e-1a2b-4c3d-8e4f-5a6b7c8d9e01';

// ---------- fixtures ----------

const HEARD_QURAN = 'يا أيها الذين آمنوا استعينوا بالصبر والصلاة';

/** A 20-minute lecture: a cue every 10 s (9.5 s of speech, then 0.5 s of silence). */
function lectureCues(): CaptionCue[] {
  const special: Record<number, CaptionCue['segments']> = {
    100: [{ type: 'speech', text: 'الصبر نصف الإيمان كما قال العلماء' }],
    110: [{ type: 'quran', range: '2:153:1-2:153:12', status: 'accepted', heard: HEARD_QURAN }],
    190: [{ type: 'speech', text: 'فمن صبر فله الأجر العظيم' }],
    200: [{ type: 'speech', text: 'إلا أن يشكو إلى الناس' }],
    800: [{ type: 'speech', text: 'الصدقة تطفئ غضب الرب' }],
  };
  const cues: CaptionCue[] = [];
  for (let t = 0; t < 1200; t += 10) {
    cues.push({ id: `c${t}`, startMs: t * 1000, endMs: (t + 9.5) * 1000, segments: special[t] ?? [{ type: 'speech', text: `حديث عام عن الأخلاق رقم ${t}` }] });
  }
  return cues;
}

function profile(): AudioProfile {
  const pauses = [];
  for (let t = 0; t < 1200; t += 10) pauses.push({ startSec: t + 9.5, endSec: t + 10, durationSec: 0.5 });
  return {
    v: 1, videoId: 'v1', rev: 'r1', source: 'review', durationSec: 1200, loudnessPerSec: [], rmsDbPerSec: [], speechFloorDb: -40,
    pauses: [{ startSec: 99, endSec: 100, durationSec: 1 }, ...pauses.filter((p) => p.startSec !== 99.5)],
    peaks: [{ startSec: 150, endSec: 152, zScore: 2.9, peakDb: -12 }],
    stats: { medianLufs: -20, speechRatio: 0.9 }, createdAt: '2026-12-08T00:00:00Z',
  };
}

class Bucket {
  constructor(public objects: Record<string, string> = {}) {}
  async get(key: string) {
    return key in this.objects ? { text: async () => this.objects[key]! } : null;
  }
  async put(key: string, value: string) {
    this.objects[key] = value;
  }
  async delete(key: string) {
    delete this.objects[key];
  }
}

type AiCall = { model: string; input: { messages: Array<{ role: string; content: string }> } };

/** Window prompts answer with clips around the sentences they see; the rank prompt flips them. */
function mockAi(opts: { fail?: boolean; rank?: unknown; answer?: (call: number) => Promise<unknown> | undefined } = {}) {
  const calls: AiCall[] = [];
  const ai = {
    async run(model: string, input: Record<string, unknown>) {
      calls.push({ model, input: input as AiCall['input'] });
      const special = opts.answer?.(calls.length);
      if (special) return special;
      if (opts.fail) throw new Error('3040: capacity');
      const messages = (input as AiCall['input']).messages;
      const content = messages[1]!.content;
      if (messages[0]!.content === RANK_SYSTEM_PROMPT) {
        return { response: JSON.stringify(opts.rank ?? { ranking: [{ id: 'c2', score: 90 }, { id: 'c1', score: 85 }] }), usage: { prompt_tokens: 400, completion_tokens: 40 } };
      }
      const candidates = [];
      if (content.includes('الصبر نصف الإيمان')) {
        candidates.push({ startSec: '01:40.3', endSec: 199.8, titleEn: 'Patience is half of faith', titleAr: 'الصبر نصف الإيمان', hookQuote: 'الصبر نصف الإيمان', reason: 'A complete reminder', score: 80 });
        candidates.push({ startSec: 300, endSec: 400, titleEn: 'Made up', titleAr: 'مختلق', hookQuote: 'كلام لم يقله أحد في هذا الدرس', reason: 'x', score: 99 });
      }
      if (content.includes('الصدقة تطفئ غضب الرب')) {
        candidates.push({ startSec: 800, endSec: 899.6, titleEn: 'Charity cools anger', titleAr: 'الصدقة تطفئ غضب الرب', hookQuote: 'الصدقة تطفئ غضب الرب', reason: 'Strong hook', score: 70 });
      }
      return { response: '```json\n' + JSON.stringify({ candidates }) + '\n```', usage: { prompt_tokens: 3000, completion_tokens: 300 } };
    },
  };
  return { ai, calls };
}

const draft = (): CaptionDraft => ({
  v: 1, videoId: 'v1', language: 'ar', version: 3, kind: 'source', origin: 'transcription', edited: false, cues: lectureCues(),
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', updatedBy: 'u1',
});

const payload = (over: Partial<ShortsSuggestPayload> = {}): ShortsSuggestPayload => ({
  runId: RUN, videoId: 'v1', channelId: 'ch1', trigger: 'manual',
  transcript: { source: 'draft', language: 'ar', key: 'v1/drafts/ar.json' },
  profileKey: shortsAudioProfileKey('v1', 'r1'), durationSec: 1200, requestedAt: '2026-12-08T11:59:00Z', ...over,
});

function setup(opts: { fail?: boolean; status?: string; trigger?: 'manual' | 'auto'; cap?: string; rank?: unknown; noDraft?: boolean; answer?: (call: number) => Promise<unknown> | undefined } = {}) {
  const reports = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  const search = createSqliteD1(SEARCH_MIGRATIONS_DIR);
  search.raw.exec(`INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, source_rev, caption_hash, transcript_source, transcript_language, transcript_key, trigger, status, audio_profile_key, duration_sec, counted_minutes, counted_month, created_at, updated_at)
    VALUES ('${RUN}', 'ch1', 'owner1', 'v1', 'u1', 'r1', 'h1', 'draft', 'ar', 'v1/drafts/ar.json', '${opts.trigger ?? 'manual'}', '${opts.status ?? 'analyzing'}', '${shortsAudioProfileKey('v1', 'r1')}', 1200, 20, '2026-12', '2026-12-08T11:59:00Z', '2026-12-08T11:59:00Z')`);
  // An older run's untouched and extracted suggestions of the same video
  search.raw.exec(`INSERT INTO short_suggestions (id, run_id, channel_id, video_id, start_sec, end_sec, duration_sec, title_en, title_ar, hook_quote, reason, score, status, created_at, updated_at) VALUES
    ('old-new', 'old-run', 'ch1', 'v1', 10, 70, 60, 'Old', 'قديم', 'h', 'r', 50, 'new', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z'),
    ('old-used', 'old-run', 'ch1', 'v1', 10, 70, 60, 'Used', 'مستعمل', 'h', 'r', 50, 'extracted', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`);
  const { ai, calls } = mockAi(opts);
  const subtitles = new Bucket(opts.noDraft ? {} : { 'v1/drafts/ar.json': JSON.stringify(draft()) });
  const media = new Bucket({ [shortsAudioProfileKey('v1', 'r1')]: JSON.stringify(profile()) });
  const sent: Array<{ type: number; payload: ShortsSuggestPayload }> = [];
  const env: ShortsSuggestEnv = { MESSAGE_QUEUE: { send: async (m) => void sent.push(m as (typeof sent)[number]) }, SEARCH_DB: search, REPORTS_DB: reports, AI: ai, subtitles, REVIEW_MEDIA: media, ...(opts.cap ? { SHORTS_SUGGEST_DAILY_NEURON_CAP: opts.cap } : {}) };
  const run = () => search.raw.prepare('SELECT * FROM short_suggestion_runs WHERE id = ?').get(RUN) as Record<string, unknown>;
  const suggestions = () => search.raw.prepare('SELECT * FROM short_suggestions ORDER BY score DESC, id').all() as Array<Record<string, unknown>>;
  const budget = () => reports.raw.prepare("SELECT reserved FROM ai_budget_daily WHERE day = ? AND feature = 'shorts_suggest'").get(DAY) as { reserved: number } | undefined;
  const usage = () => reports.raw.prepare("SELECT SUM(neurons) AS neurons, SUM(calls) AS calls FROM ai_usage_daily WHERE day = ? AND feature = 'shorts_suggest'").get(DAY) as { neurons: number | null; calls: number | null };
  return { env, sent, media, calls, run, suggestions, budget, usage, reports, search };
}

// ---------- the job ----------

describe('suggested Shorts job', () => {
  it('reads the draft with Quran masked, asks per window, guards, ranks and writes the suggestions', async () => {
    const t = setup();
    const outcome = await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: false, now: NOW });
    expect(outcome).toEqual({ status: 'done', result: 'ready', suggestions: 2 });

    // 20 minutes = 2 windows of 12 minutes with 2 minutes of overlap, then one rank call
    const windowCalls = t.calls.filter((c) => c.input.messages[0]!.content !== RANK_SYSTEM_PROMPT);
    expect(windowCalls).toHaveLength(2);
    expect(t.calls).toHaveLength(3);
    expect(t.calls.every((c) => c.model === SHORTS_SUGGEST_MODEL)).toBe(true);
    const prompt = windowCalls[0]!.input.messages[1]!.content;
    expect(prompt).toContain('[01:50.0] [QURAN:2:153]');
    expect(prompt).not.toContain('استعينوا');
    expect(t.calls.map((c) => JSON.stringify(c.input)).join('')).not.toContain(HEARD_QURAN);
    expect(prompt).toContain('‖pause');
    expect(prompt).toContain('↑emphasis');
    expect(prompt.startsWith('<content>')).toBe(true);

    const rows = t.suggestions();
    // The older run's untouched suggestion is replaced; the extracted one stays
    expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining(['old-used']));
    expect(rows.find((r) => r.id === 'old-new')).toBeUndefined();
    const fresh = rows.filter((r) => r.run_id === RUN);
    expect(fresh.map((r) => r.title_en)).toEqual(['Charity cools anger', 'Patience is half of faith']);
    expect(fresh.map((r) => r.score)).toEqual([90, 85]);
    const patience = fresh[1]!;
    // Snapped into the pause before the hook; the exception «إلا أن يشكو…» right after the end pulled it on
    expect(patience.start_sec).toBe(99.75);
    expect(patience.end_sec).toBe(209.9);
    expect(patience.status).toBe('new');
    expect(JSON.parse(String(patience.audio_signals_json))).toEqual(expect.arrayContaining([{ kind: 'emphasis', atSec: 150, value: 2.9 }]));
    expect(fresh.find((r) => r.title_en === 'Made up')).toBeUndefined();

    const run = t.run();
    expect(run.status).toBe('ready');
    expect(run.model).toBe(SHORTS_SUGGEST_MODEL);
    expect(run.counted_minutes).toBe(20);
    expect(run.counted_month).toBe('2026-12');
    expect(run.completed_at).toBe(new Date(NOW).toISOString());
    expect(Number(run.neurons_used)).toBeGreaterThan(0);
    // Reserved the worst case, settled to what was really spent
    expect(t.usage().calls).toBe(3);
    expect(t.budget()!.reserved).toBeCloseTo(Number(t.usage().neurons), 6);
    expect(Number(run.neurons_used)).toBeCloseTo(Number(t.usage().neurons), 6);
  });

  it('a duplicate delivery of a finished run does nothing', async () => {
    const t = setup({ status: 'ready' });
    expect(await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: true, now: NOW })).toEqual({ status: 'done', result: 'skipped' });
    expect(t.calls).toHaveLength(0);
  });

  it('automatic runs stop at 60% of the day\'s cap; on-demand presses keep the rest', async () => {
    expect(runNeuronCap({}, 'manual')).toBe(DEFAULT_SHORTS_SUGGEST_DAILY_NEURON_CAP);
    expect(runNeuronCap({ SHORTS_SUGGEST_DAILY_NEURON_CAP: '1000' }, 'auto')).toBe(600);

    const auto = setup({ trigger: 'auto', cap: '1000' });
    auto.reports.raw.exec(`INSERT INTO ai_budget_daily (day, feature, reserved) VALUES ('${DAY}', 'shorts_suggest', 700)`);
    const out = await handleShortsSuggest(payload({ trigger: 'auto' }), auto.env, logger, { lastAttempt: false, now: NOW });
    expect(out).toEqual({ status: 'done', result: 'failed', error: 'budget_exhausted' });
    expect(auto.calls).toHaveLength(0);
    expect(auto.run()).toMatchObject({ status: 'failed', error: 'budget_exhausted', counted_minutes: 0 });
    expect(auto.suggestions().find((r) => r.id === 'old-new')).toBeDefined();

    const manual = setup({ cap: '1000' });
    manual.reports.raw.exec(`INSERT INTO ai_budget_daily (day, feature, reserved) VALUES ('${DAY}', 'shorts_suggest', 700)`);
    expect((await handleShortsSuggest(payload(), manual.env, logger, { lastAttempt: false, now: NOW })).status).toBe('done');
    expect(manual.run().status).toBe('ready');

    const spent = setup({ cap: '1000' });
    spent.reports.raw.exec(`INSERT INTO ai_budget_daily (day, feature, reserved) VALUES ('${DAY}', 'shorts_suggest', 1000)`);
    expect(await handleShortsSuggest(payload(), spent.env, logger, { lastAttempt: false, now: NOW })).toEqual({ status: 'done', result: 'failed', error: 'budget_exhausted' });
  });

  it('when every model call fails: retry while attempts remain, then fail the run and give the allowance back', async () => {
    const t = setup({ fail: true });
    expect(await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: false, now: NOW })).toEqual({ status: 'retry', error: '3040: capacity' });
    expect(t.run().status).toBe('analyzing');
    expect(t.budget()!.reserved).toBe(0);
    expect(await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: true, now: NOW })).toEqual({ status: 'done', result: 'failed', error: 'ai_failed' });
    expect(t.run()).toMatchObject({ status: 'failed', error: 'ai_failed', counted_minutes: 0 });
    // The source video's suggestions are untouched by a failed run
    expect(t.suggestions().map((r) => r.id).sort()).toEqual(['old-new', 'old-used']);
  });

  it('a broken rank answer keeps the window scores; a missing transcript fails the run cleanly', async () => {
    const t = setup({ rank: { nonsense: true } });
    await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: false, now: NOW });
    expect(t.suggestions().filter((r) => r.run_id === RUN).map((r) => r.score)).toEqual([80, 70]);

    const gone = setup({ noDraft: true });
    expect(await handleShortsSuggest(payload(), gone.env, logger, { lastAttempt: false, now: NOW })).toEqual({ status: 'done', result: 'failed', error: 'no_transcript' });
    expect(gone.calls).toHaveLength(0);
  });

  it('reads a published track and the review transcript too', async () => {
    const vtt = ['WEBVTT', '', ...lectureCues().filter((c) => c.segments[0]!.type === 'speech').map((c) => {
      const ts = (ms: number) => new Date(ms).toISOString().slice(11, 23);
      return `${ts(c.startMs)} --> ${ts(c.endMs)}\n${(c.segments[0] as { text: string }).text}\n`;
    })].join('\n');
    const t = setup();
    (t.env.subtitles as Bucket).objects['v1/ar.vtt'] = vtt;
    const out = await handleShortsSuggest(payload({ transcript: { source: 'published', language: 'ar', key: 'v1/ar.vtt' } }), t.env, logger, { lastAttempt: false, now: NOW });
    expect(out.status).toBe('done');
    expect(t.run().status).toBe('ready');

    const r = setup();
    (r.env.REVIEW_MEDIA as Bucket).objects['review/v1/r1/transcript.json'] = JSON.stringify({
      videoId: 'v1',
      segments: lectureCues().map((c) => (c.segments[0]!.type === 'quran' ? { startMs: c.startMs, endMs: c.endMs, text: '', quran: { range: c.segments[0]!.range, status: 'exact' } } : { startMs: c.startMs, endMs: c.endMs, text: (c.segments[0] as { text: string }).text })),
    });
    await handleShortsSuggest(payload({ transcript: { source: 'review', language: 'ar', key: 'review/v1/r1/transcript.json' } }), r.env, logger, { lastAttempt: false, now: NOW });
    expect(r.calls[0]!.input.messages[1]!.content).toContain('[QURAN:2:153]');
    expect(r.run().status).toBe('ready');
  });

  it('window text: stamped lines with the strongest audio markers in time order', () => {
    const lines = [{ startSec: 0, endSec: 5, text: 'a', quran: false }, { startSec: 6, endSec: 9, text: 'b', quran: false }];
    const text = windowPromptText({ index: 0, startSec: 0, endSec: 9, lines }, { pauses: [{ startSec: 5, endSec: 6, durationSec: 1 }, { startSec: 9, endSec: 9.3, durationSec: 0.3 }], peaks: [{ startSec: 7, endSec: 8, zScore: 2, peakDb: -10 }] });
    expect(text).toBe('[00:00.0] a\n[00:05.0] ‖pause 1.0s‖\n[00:06.0] b\n[00:07.0] ↑emphasis');
  });
});

// ---------- the queue ----------

describe('suggested Shorts queue', () => {
  const message = (body: unknown, attempts = 1) => {
    const m = { body: body as ShortsSuggestQueueMessage['body'], attempts, acked: false, retried: undefined as undefined | { delaySeconds?: number }, ack() { m.acked = true; }, retry(o?: { delaySeconds?: number }) { m.retried = o ?? {}; } };
    return m;
  };

  it('routes by type, drops invalid payloads, retries with backoff and acks the last failure', async () => {
    expect(isShortsSuggestMessage({ body: { type: MessageType.ShortsSuggest } })).toBe(true);
    expect(isShortsSuggestMessage({ body: { type: MessageType.CaptionJob } })).toBe(false);
    const t = setup({ fail: true });
    const bad = message({ type: MessageType.ShortsSuggest, payload: { runId: '../x' } });
    const first = message({ type: MessageType.ShortsSuggest, payload: payload() }, 1);
    await processShortsSuggestMessages([bad, first], t.env, logger, NOW);
    expect(bad.acked).toBe(true);
    expect(first.retried).toEqual({ delaySeconds: 30 });
    const last = message({ type: MessageType.ShortsSuggest, payload: payload() }, 4);
    await processShortsSuggestMessages([last], t.env, logger, NOW);
    expect(last.acked).toBe(true);
    expect(t.run().status).toBe('failed');
  });

  it('a storage error is retried (then the DLQ), never acked', async () => {
    const t = setup();
    t.env.SEARCH_DB = { prepare() { throw new Error('D1 down'); } } as never;
    const m = message({ type: MessageType.ShortsSuggest, payload: payload() }, 2);
    await processShortsSuggestMessages([m], t.env, logger, NOW);
    expect(m.acked).toBe(false);
    expect(m.retried).toEqual({ delaySeconds: 60 });
  });
});

// ---------- the admin's Shorts jobs page (search migration 0159) ----------

describe('suggested Shorts job: attempts, log and the Errors page', () => {
  const lines = (t: ReturnType<typeof setup>) =>
    t.search.raw.prepare("SELECT round, attempt, event, detail FROM shorts_job_log WHERE job_kind = 'suggest' AND job_id = ? ORDER BY id").all(RUN) as Array<{ round: number; attempt: number | null; event: string; detail: string | null }>;

  it('records the queue attempt, the count it wrote and the attempt\'s log lines', async () => {
    const t = setup();
    const out = await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: false, now: NOW, attempt: 2 });
    expect(out).toMatchObject({ status: 'done', result: 'ready' });
    const run = t.run();
    expect(run.attempt).toBe(2);
    expect(run.suggestions_made).toBe((out as { suggestions: number }).suggestions);
    expect(run.counted_minutes).toBe(20);
    expect(lines(t).map((l) => l.event)).toEqual(['attempt_started', 'ready']);
    expect(lines(t)[1]).toMatchObject({ round: 1, attempt: 2, detail: String(run.suggestions_made) });
  });

  it('charges no hours for an admin\'s free retry (charge 0)', async () => {
    const t = setup();
    t.search.raw.exec(`UPDATE short_suggestion_runs SET charge = 0, round = 2, counted_minutes = 0 WHERE id = '${RUN}'`);
    await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: true, now: NOW, attempt: 1 });
    expect(t.run()).toMatchObject({ status: 'ready', counted_minutes: 0, round: 2 });
    expect(lines(t).every((l) => l.round === 2)).toBe(true);
  });

  it('logs the retry it asks for, then flags the Errors page with Retry when the last attempt gives up', async () => {
    const posted: string[] = [];
    const realFetch = global.fetch;
    global.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      posted.push(String(init?.body ?? ''));
      return new Response('{}', { status: 202 });
    }) as typeof fetch;
    try {
      const t = setup({ fail: true });
      const env = { ...t.env, ERRORS_INGEST_URL: 'https://admin.example/internal/errors', INTERNAL_API_KEY: 'k' };
      expect(await handleShortsSuggest(payload(), env, logger, { lastAttempt: false, now: NOW, attempt: 1 })).toMatchObject({ status: 'retry' });
      expect(await handleShortsSuggest(payload(), env, logger, { lastAttempt: true, now: NOW, attempt: 4 })).toMatchObject({ result: 'failed', error: 'ai_failed' });
      expect(lines(t).map((l) => `${l.attempt}:${l.event}`)).toEqual(['1:attempt_started', '1:windows_failed', '1:retry_scheduled', '4:attempt_started', '4:windows_failed', '4:failed']);
      await new Promise((r) => setTimeout(r, 20));
      const report = posted.map((b) => JSON.parse(b) as { events?: Array<{ action?: { key: string; retry?: { path: string; body: { runId: string } } } }> }).flatMap((b) => b.events ?? []);
      expect(report.map((e) => e.action?.key)).toContain(`short-suggest:${RUN}`);
      expect(report.find((e) => e.action?.key === `short-suggest:${RUN}`)?.action?.retry).toMatchObject({ path: '/internal/shorts/runs/retry', body: { runId: RUN } });
    } finally {
      global.fetch = realFetch;
    }
  });

  it('leaves a cancelled run alone (an admin\'s Cancel)', async () => {
    const t = setup({ status: 'failed' });
    expect(await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: true, now: NOW, attempt: 1 })).toEqual({ status: 'done', result: 'skipped' });
    expect(lines(t)).toEqual([]);
  });
});

// ---------- a long video, over several queue runs ----------

describe('suggested Shorts job: long videos', () => {
  const FILE = shortsProgressKey({ videoId: 'v1', runId: RUN });
  /** True from the `n`th question on */
  const stopAfter = (n: number) => {
    let asked = 0;
    return () => ++asked > n;
  };

  it('goes on as a new message when its time is used up, and pays for no window twice', async () => {
    const t = setup();
    const first = await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: false, now: NOW, shouldStop: stopAfter(1) });
    expect(first).toEqual({ status: 'continued' });
    expect(t.calls).toHaveLength(1);
    expect(t.run().status).toBe('analyzing');
    expect(t.sent).toEqual([expect.objectContaining({ type: MessageType.ShortsSuggest, payload: { ...payload(), continuation: 1 } })]);
    expect(t.media.objects[FILE]).toBeDefined();
    // Between the runs only what was spent stays reserved
    expect(t.budget()!.reserved).toBeCloseTo(Number(t.usage().neurons), 6);

    // The day's cap is for new analyses: this one has begun
    t.reports.raw.exec(`UPDATE ai_budget_daily SET reserved = 1000000 WHERE feature = 'shorts_suggest'`);
    const second = await handleShortsSuggest(t.sent[0]!.payload, t.env, logger, { lastAttempt: false, now: NOW });
    expect(second).toEqual({ status: 'done', result: 'ready', suggestions: 2 });
    // Two windows and the rank, each asked once over both runs
    expect(t.calls).toHaveLength(3);
    expect(new Set(t.calls.map((c) => c.input.messages[1]!.content)).size).toBe(3);
    expect(Number(t.run().neurons_used)).toBeCloseTo(Number(t.usage().neurons), 6);
    expect(t.media.objects[FILE]).toBeUndefined();
  });

  it('a call without an answer ends at its limit; the other windows still give suggestions', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'], now: NOW });
    try {
      const t = setup({ answer: (call) => (call === 1 ? new Promise(() => undefined) : undefined) });
      let outcome: unknown;
      const job = handleShortsSuggest(payload(), t.env, logger, { lastAttempt: false, now: NOW }).then((o) => (outcome = o));
      // Many turns: on a busy machine the job's own work can lag behind the test's clock
      for (let i = 0; i < 5_000 && !outcome; i++) {
        await new Promise((r) => setImmediate(r));
        await jest.advanceTimersByTimeAsync(1_000);
      }
      await job;
      expect(outcome).toMatchObject({ status: 'done', result: 'ready', suggestions: 1 });
      expect(t.search.raw.prepare("SELECT detail FROM shorts_job_log WHERE event = 'windows_failed'").get()).toEqual({ detail: '1/2' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('starts over when the transcript was edited between the runs', async () => {
    const t = setup();
    await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: false, now: NOW, shouldStop: stopAfter(1) });
    const edited = draft();
    edited.cues[0]!.segments = [{ type: 'speech', text: 'نص معدل' }];
    (t.env.subtitles as Bucket).objects['v1/drafts/ar.json'] = JSON.stringify(edited);
    await handleShortsSuggest(t.sent[0]!.payload, t.env, logger, { lastAttempt: false, now: NOW });
    expect(t.calls).toHaveLength(4);
    expect(t.run().status).toBe('ready');
  });

  it('gives back what a run the runtime ended had reserved', async () => {
    const t = setup();
    await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: false, now: NOW, shouldStop: stopAfter(1) });
    const kept = JSON.parse(t.media.objects[FILE]!);
    t.media.objects[FILE] = JSON.stringify({ ...kept, reservation: { at: NOW, estimate: 500, spent: 0 } });
    t.reports.raw.exec(`UPDATE ai_budget_daily SET reserved = reserved + 500 WHERE feature = 'shorts_suggest'`);
    await handleShortsSuggest(payload(), t.env, logger, { lastAttempt: false, now: NOW, attempt: 2 });
    expect(t.budget()!.reserved).toBeCloseTo(Number(t.usage().neurons), 6);
  });

  it('is not continued for ever, and a cancelled run leaves no file', async () => {
    const t = setup();
    const last = payload({ continuation: SHORTS_MAX_CONTINUATIONS });
    expect(await handleShortsSuggest(last, t.env, logger, { lastAttempt: false, now: NOW, shouldStop: stopAfter(1) })).toMatchObject({ status: 'retry' });
    expect(t.media.objects[FILE]).toBeDefined();
    expect(await handleShortsSuggest(last, t.env, logger, { lastAttempt: true, now: NOW, shouldStop: () => true })).toEqual({ status: 'done', result: 'failed', error: 'ai_failed' });
    expect(t.sent).toHaveLength(0);
    expect(t.media.objects[FILE]).toBeUndefined();

    const c = setup();
    await handleShortsSuggest(payload(), c.env, logger, { lastAttempt: false, now: NOW, shouldStop: stopAfter(1) });
    c.search.raw.exec(`UPDATE short_suggestion_runs SET status = 'failed', error = 'cancelled' WHERE id = '${RUN}'`);
    expect(await handleShortsSuggest(c.sent[0]!.payload, c.env, logger, { lastAttempt: false, now: NOW })).toEqual({ status: 'done', result: 'skipped' });
    expect(c.media.objects[FILE]).toBeUndefined();
  });

  it('a message that had no time left in its batch goes on without using up a retry', async () => {
    const t = setup();
    const m = { body: { type: MessageType.ShortsSuggest, payload: payload() }, attempts: 1, ack: jest.fn(), retry: jest.fn() };
    await processShortsSuggestMessages([m], t.env, logger, NOW, undefined, Date.now() - 6 * 60_000);
    expect(m.ack).toHaveBeenCalledTimes(1);
    expect(m.retry).not.toHaveBeenCalled();
    expect(t.calls).toHaveLength(0);
    expect(t.sent[0]!.payload.continuation).toBe(1);
  });
});
