/**
 * The caption budget as the admin sets it (caption settings: monthly budget × daily share, or no
 * daily limit), read live from SEARCH_DB `caption_settings` so queued jobs follow a change, and
 * automatic transcription's language detection. Real SQL (node:sqlite), fake speech: no AI.
 */
import { createLogger } from '@al-ummah/logger';
import { MessageType, QuranIndex, type CaptionJobPayload } from '@al-ummah/shared-types';
import { isBudgetSpent, reserveBudget, utcMonthStart } from '../moderation/budget';
import { USD_PER_NEURON } from '../moderation/pricing';
import { liveBudget, resetLiveBudgetCache } from '../captions/budget-settings';
import { budgetWaitSeconds, MAX_QUEUE_DELAY_SECONDS, processCaptionJobMessages, type CaptionAsr } from '../captions/job';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';
import { miniQuranRows } from './fixtures/quran-mini';

const logger = createLogger('processor-test', { logLevel: 'error' });
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-06T12:00:00Z');

function reportsDb() {
  return createSqliteD1(REPORTS_MIGRATIONS_DIR);
}
/** SEARCH_DB with only the caption_settings table (api-videos search migration 0149). */
function searchDb(rows: Record<string, unknown> = {}) {
  const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  db.raw.exec('CREATE TABLE caption_settings (path TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL)');
  for (const [path, value] of Object.entries(rows)) set(db, path, value);
  return db;
}
function set(db: ReturnType<typeof createSqliteD1>, path: string, value: unknown) {
  db.raw.prepare('INSERT OR REPLACE INTO caption_settings (path, value, updated_by, updated_at) VALUES (?, ?, ?, ?)').run(path, typeof value === 'string' && value.startsWith('!') ? value.slice(1) : JSON.stringify(value), 'usr_admin', '2026-12-06T00:00:00Z');
}
const reservedOn = (db: ReturnType<typeof createSqliteD1>, day: string, feature = 'captions') =>
  Number(db.raw.prepare('SELECT reserved FROM ai_budget_daily WHERE day = ? AND feature = ?').get(day, feature)?.reserved ?? 0);

beforeEach(() => resetLiveBudgetCache());

describe('budget periods', () => {
  it('day mode is unchanged: the cap is per UTC day', async () => {
    const db = reportsDb();
    expect(await reserveBudget(db, 100, 60, NOW, 'captions')).toBe(true);
    expect(await reserveBudget(db, 100, 60, NOW, 'captions')).toBe(true); // starts below the cap
    expect(await reserveBudget(db, 100, 1, NOW, 'captions')).toBe(false);
    // The next day starts again
    expect(await reserveBudget(db, 100, 60, NOW + DAY, 'captions')).toBe(true);
  });

  it('month mode caps the month total across days and refuses at the cap', async () => {
    const db = reportsDb();
    const first = Date.parse('2026-12-01T10:00:00Z');
    expect(utcMonthStart(NOW)).toBe('2026-12-01');
    expect(await reserveBudget(db, 100, 70, first, 'captions', 'month')).toBe(true);
    expect(await reserveBudget(db, 100, 20, first + 2 * DAY, 'captions', 'month')).toBe(true);
    expect(await isBudgetSpent(db, 100, NOW, 'captions', 'month')).toBe(false);
    // 90 reserved this month: one more starts below the cap, then it is spent
    expect(await reserveBudget(db, 100, 30, NOW, 'captions', 'month')).toBe(true);
    expect(await isBudgetSpent(db, 100, NOW, 'captions', 'month')).toBe(true);
    expect(await reserveBudget(db, 100, 1, NOW + DAY, 'captions', 'month')).toBe(false);
    // Day mode on the same rows would still allow today: only the month cap stops it
    expect(await reserveBudget(db, 100, 1, NOW + DAY, 'captions')).toBe(true);
    // Another feature and last month's days don't count
    expect(await reserveBudget(db, 100, 50, NOW, 'inline_translate', 'month')).toBe(true);
    expect(await reserveBudget(db, 100, 99, Date.parse('2027-01-01T00:30:00Z'), 'captions', 'month')).toBe(true);
    expect(reservedOn(db, '2027-01-01')).toBe(99);
  });

  it('month mode under concurrency crosses the cap by at most one reservation', async () => {
    const db = reportsDb();
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => reserveBudget(db, 100, 10, NOW + (i % 3) * DAY, 'captions', 'month')));
    expect(results.filter(Boolean).length).toBe(10);
  });

  it('a month-long wait re-checks at most every 12 hours, and lands after the 1st otherwise', () => {
    expect(budgetWaitSeconds(NOW, () => 0, 'month')).toBe(MAX_QUEUE_DELAY_SECONDS);
    const lastHour = Date.parse('2026-12-31T23:00:00Z');
    expect(budgetWaitSeconds(lastHour, () => 0, 'month')).toBe(3600 + 60);
    expect(budgetWaitSeconds(lastHour, () => 0)).toBe(3600 + 60);
  });
});

describe('liveBudget', () => {
  it('reads the admin rows: monthly × 1/share per day, or the month with no daily limit', async () => {
    const db = searchDb({ monthlyBudgetUsd: 300, budgetDailyShare: 15, 'inline.monthlyBudgetUsd': 30 });
    const captions = await liveBudget({ SEARCH_DB: db }, 'captions', { dailyBudgetUsd: 1 }, NOW);
    expect(captions).toEqual({ capNeurons: 20 / USD_PER_NEURON, period: 'day', dailyUsd: 20, monthlyUsd: 300, dailyShare: 15 });
    const inline = await liveBudget({ SEARCH_DB: db }, 'inline', { dailyBudgetUsd: 1 }, NOW);
    expect(inline.dailyUsd).toBe(2);
    resetLiveBudgetCache();
    set(db, 'budgetDailyShare', null);
    const month = await liveBudget({ SEARCH_DB: db }, 'captions', { dailyBudgetUsd: 1 }, NOW);
    expect(month).toEqual({ capNeurons: 300 / USD_PER_NEURON, period: 'month', dailyUsd: 300, monthlyUsd: 300, dailyShare: null });
  });

  it('falls back per value to the queued budget, then to the daily budget × 30; ignores invalid rows', async () => {
    const db = searchDb({ monthlyBudgetUsd: '!not json', budgetDailyShare: 99 });
    expect(await liveBudget({ SEARCH_DB: db }, 'captions', { dailyBudgetUsd: 2, budget: { monthlyBudgetUsd: 70, dailyShare: 7 } }, NOW)).toMatchObject({ period: 'day', dailyUsd: 10, monthlyUsd: 70 });
    resetLiveBudgetCache();
    expect(await liveBudget({ SEARCH_DB: db }, 'captions', { dailyBudgetUsd: 2 }, NOW)).toMatchObject({ period: 'day', dailyUsd: 2, monthlyUsd: 60, dailyShare: 30 });
    expect(await liveBudget({}, 'inline', { dailyBudgetUsd: 0.5 }, NOW)).toMatchObject({ dailyUsd: 0.5, monthlyUsd: 15 });
  });

  it('an unreadable table never throws: the queued budget applies', async () => {
    const broken = { prepare: () => { throw new Error('D1 down'); } } as never;
    const warn = jest.fn();
    expect(await liveBudget({ SEARCH_DB: broken }, 'captions', { dailyBudgetUsd: 3 }, NOW, { warn })).toMatchObject({ dailyUsd: 3 });
    expect(warn).toHaveBeenCalled();
  });

  it('caches the rows for a minute', async () => {
    const db = searchDb({ monthlyBudgetUsd: 30 });
    expect((await liveBudget({ SEARCH_DB: db }, 'captions', { dailyBudgetUsd: 1 }, NOW)).monthlyUsd).toBe(30);
    set(db, 'monthlyBudgetUsd', 60);
    expect((await liveBudget({ SEARCH_DB: db }, 'captions', { dailyBudgetUsd: 1 }, NOW + 30_000)).monthlyUsd).toBe(30);
    expect((await liveBudget({ SEARCH_DB: db }, 'captions', { dailyBudgetUsd: 1 }, NOW + 61_000)).monthlyUsd).toBe(60);
  });
});

// ---------------------------------------------------------------------------
// The transcription job with the live budget and language detection
// ---------------------------------------------------------------------------

const JOB = 'job-2222-3333';
const index = new QuranIndex(QuranIndex.build(miniQuranRows(), 'v-test', new Date().toISOString()));

class Bucket {
  store = new Map<string, { value: string; etag: string }>();
  n = 0;
  set(key: string, value: string) {
    this.store.set(key, { value, etag: `e${++this.n}` });
  }
  async get(key: string) {
    const v = this.store.get(key);
    return v ? { text: async () => v.value, arrayBuffer: async () => new TextEncoder().encode(v.value).buffer as ArrayBuffer, etag: v.etag } : null;
  }
  async put(key: string, value: string, opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
    const cur = this.store.get(key);
    if (opts?.onlyIf?.etagDoesNotMatch === '*' && cur) return null;
    if (opts?.onlyIf?.etagMatches && cur?.etag !== opts.onlyIf.etagMatches) return null;
    this.set(key, value);
    return { key };
  }
  async list({ prefix }: { prefix: string }) {
    return { objects: [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false };
  }
  async delete(keys: string | string[]) {
    for (const k of [keys].flat()) this.store.delete(k);
  }
}

function jobSetup(opts: { search?: ReturnType<typeof createSqliteD1>; progressStatus?: (body: Record<string, unknown>) => number } = {}) {
  const REVIEW_MEDIA = new Bucket();
  REVIEW_MEDIA.set(`captions-work/${JOB}/manifest.json`, JSON.stringify({ jobId: JOB, videoId: 'v1', durationMs: 1_170_000, audio: [0, 1].map((i) => ({ key: `captions-work/${JOB}/a${i}.mp3`, startMs: i * 600_000, endMs: (i + 1) * 600_000 })) }));
  for (const i of [0, 1]) REVIEW_MEDIA.set(`captions-work/${JOB}/a${i}.mp3`, `audio-${i}`);
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const sent: Array<{ message: { type: number; payload: CaptionJobPayload }; options?: { delaySeconds?: number } }> = [];
  const env = {
    REPORTS_DB: reportsDb(),
    ...(opts.search ? { SEARCH_DB: opts.search } : {}),
    REVIEW_MEDIA,
    subtitles: new Bucket(),
    VIDEOS: {
      fetch: async (url: RequestInfo, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ path, body });
        return new Response('{}', { status: path.endsWith('/progress') ? (opts.progressStatus?.(body) ?? 200) : 200 });
      },
    },
    MESSAGE_QUEUE: { send: async (message: never, options?: { delaySeconds?: number }) => void sent.push({ message, ...(options ? { options } : {}) }) },
    INTERNAL_API_KEY: 'internal',
    ERRORS_INGEST_URL: 'https://admin.example/internal/errors',
  };
  return { env, calls, sent, REVIEW_MEDIA };
}
const payload = (over: Partial<CaptionJobPayload> = {}): CaptionJobPayload => ({
  jobId: JOB, videoId: 'v1', language: 'en', replace: false, requestedBy: 'system', audioManifestKey: `captions-work/${JOB}/manifest.json`,
  nextChunk: 0, model: '@cf/openai/whisper-large-v3-turbo', dailyBudgetUsd: 100, requestedAt: '2026-12-06T00:00:00.000Z', ...over,
});
const message = (p: CaptionJobPayload) => ({ body: { id: 'm', type: MessageType.CaptionJob, payload: p }, attempts: 1, ack: jest.fn(), retry: jest.fn() });
const asr = (detected?: string): CaptionAsr & { languages: Array<string | undefined> } => {
  const languages: Array<string | undefined> = [];
  return {
    provider: 'fake',
    languages,
    async transcribe(audio, language, _prompt, usage) {
      languages.push(language);
      usage.push({ model: '@cf/openai/whisper-large-v3-turbo', inputUnits: 600, outputUnits: 0 });
      return { segments: [{ startMs: audio.startMs, endMs: audio.startMs + 4000, text: 'قال الشيخ في درس اليوم' }], ...(language === undefined && detected ? { language: detected } : {}) };
    },
  };
};
const deps = (a: CaptionAsr) => ({ asr: a, quranIndex: async () => index, now: () => NOW });

beforeEach(() => {
  globalThis.fetch = jest.fn(async () => new Response('{}')) as never;
});

describe('caption job and the live budget', () => {
  it('an admin change applies to a job already queued: the D1 row wins over the payload', async () => {
    // The payload was queued with $100/day; the admin since set $0.0001/month at 1/30 per day
    const search = searchDb({ monthlyBudgetUsd: 0.0001, budgetDailyShare: 30 });
    const { env, sent, calls } = jobSetup({ search });
    const m = message(payload());
    await processCaptionJobMessages([m], env as never, undefined, logger, deps(asr()));
    expect(m.ack).toHaveBeenCalled();
    expect(calls[0]).toMatchObject({ body: { status: 'waiting_budget' } });
    expect(sent[0]?.options?.delaySeconds).toBeGreaterThan(0);
  });

  it('no daily limit: a large day passes while the month has room', async () => {
    const search = searchDb({ monthlyBudgetUsd: 1, budgetDailyShare: null });
    const { env, sent } = jobSetup({ search });
    // 0.9 USD already reserved today: over 1/30 of the month, under the month
    env.REPORTS_DB.raw.prepare('INSERT INTO ai_budget_daily (day, feature, reserved) VALUES (?, ?, ?)').run('2026-12-06', 'captions', 0.9 / USD_PER_NEURON);
    const m = message(payload());
    await processCaptionJobMessages([m], env as never, undefined, logger, deps(asr()));
    expect(sent[0]?.message.payload.nextChunk).toBe(1);
  });
});

describe('language detection (automatic transcription, auto-detect)', () => {
  it('chunk 0 runs without a language; the progress carries the detected one; later deliveries use it', async () => {
    const { env, sent, calls } = jobSetup();
    const a = asr('ar');
    await processCaptionJobMessages([message(payload({ detectLanguage: true }))], env as never, undefined, logger, deps(a));
    expect(a.languages).toEqual([undefined]);
    // The progress reports (the step's spend goes to /cost, admin Captions jobs view)
    expect(calls.map((c) => c.body).filter((b) => 'status' in (b as object))).toEqual([{ status: 'transcribing', done: 0, total: 2 }, { status: 'transcribing', done: 0, total: 2, language: 'ar' }]);
    const next = sent[0]!.message.payload;
    expect(next).toMatchObject({ nextChunk: 1, language: 'ar', detectLanguage: false });

    await processCaptionJobMessages([message(next)], env as never, undefined, logger, deps(a));
    expect(a.languages).toEqual([undefined, 'ar']);
    await processCaptionJobMessages([message(sent[1]!.message.payload)], env as never, undefined, logger, deps(a));
    expect(env.subtitles.store.has('v1/drafts/ar.json')).toBe(true);
  });

  it('a redelivery that still carries the first guess drafts in the detected language', async () => {
    const { env, sent } = jobSetup();
    const a = asr('ar');
    await processCaptionJobMessages([message(payload({ detectLanguage: true }))], env as never, undefined, logger, deps(a));
    // The send of the next delivery was lost; the queue redelivers the original payload with nextChunk 1 later
    await processCaptionJobMessages([message(payload({ detectLanguage: true, nextChunk: 1 }))], env as never, undefined, logger, deps(a));
    expect(a.languages).toEqual([undefined, 'ar']);
    expect(sent.length).toBe(2);
    await processCaptionJobMessages([message(payload({ detectLanguage: true, nextChunk: 2 }))], env as never, undefined, logger, deps(a));
    expect(env.subtitles.store.has('v1/drafts/ar.json')).toBe(true);
    expect(env.subtitles.store.has('v1/drafts/en.json')).toBe(false);
  });

  it('no detection: the job keeps its language', async () => {
    const { env, sent, calls } = jobSetup();
    await processCaptionJobMessages([message(payload({ detectLanguage: true }))], env as never, undefined, logger, deps(asr()));
    expect(calls.some((c) => 'language' in c.body)).toBe(false);
    expect(sent[0]!.message.payload).toMatchObject({ language: 'en', detectLanguage: true });
  });

  it('api-videos refusing the language (409) stops the job quietly and deletes its work', async () => {
    const { env, sent, REVIEW_MEDIA } = jobSetup({ progressStatus: (b) => (b.language ? 409 : 200) });
    const m = message(payload({ detectLanguage: true }));
    await processCaptionJobMessages([m], env as never, undefined, logger, deps(asr('ar')));
    expect(m.ack).toHaveBeenCalled();
    expect(m.retry).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect([...REVIEW_MEDIA.store.keys()].some((k) => k.startsWith(`captions-work/${JOB}/`))).toBe(false);
  });

  it('a job without detectLanguage never omits its language', async () => {
    const { env } = jobSetup();
    const a = asr('ar');
    await processCaptionJobMessages([message(payload())], env as never, undefined, logger, deps(a));
    expect(a.languages).toEqual(['en']);
  });
});
