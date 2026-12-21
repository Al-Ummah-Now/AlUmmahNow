/**
 * Captions of any length (owner 2026-12-20: "you need to remove any limits"): a 6-hour job runs
 * chunk by chunk, waits for the budget and goes on the next day, resumes after a failure at the
 * chunk that failed; a 30-hour transcript with more text than the old draft limit keeps every cue;
 * its translation runs batch by batch; DeepL gets at most 50 texts a request. Fake speech and
 * translators only: no AI.
 */
jest.mock('../moderation/budget', () => ({ isBudgetSpent: jest.fn(async () => false), reserveBudget: jest.fn(async () => true), settleBudget: jest.fn(async () => undefined) }));
jest.mock('../moderation/usage', () => ({ recordUsage: jest.fn(async () => 10) }));

import type { Logger } from '@al-ummah/logger';
import {
  MessageType,
  QuranIndex,
  batchMaskedCues,
  captionDraftKey,
  maskCues,
  validateCaptionCues,
  type CaptionDraft,
  type CaptionJobPayload,
  type CaptionTranslatePayload,
} from '@al-ummah/shared-types';
import { reserveBudget } from '../moderation/budget';
import { CAPTION_JOB_LAST_ATTEMPT, processCaptionJobMessages, type CaptionAsr } from '../captions/job';
import { processCaptionTranslateMessages } from '../captions/translate';
import { DEEPL_MAX_TEXTS, DeepLTranslator, FixtureTranslator, deeplGroups } from '../captions/translator';
import { ProviderError } from '../review/provider';
import { miniQuranRows } from './fixtures/quran-mini';

const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), job: jest.fn() } as unknown as Logger;
const JOB = 'job-long-0000-1111';
const HOUR = 3_600_000;
const CHUNK_MS = 600_000;
const RECITED = 'قل هو الله احد الله الصمد لم يلد ولم يولد ولم يكن له كفوا احد';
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
  read<T>(key: string): T | null {
    const v = this.store.get(key);
    return v ? (JSON.parse(v.value) as T) : null;
  }
  async list({ prefix }: { prefix: string }) {
    return { objects: [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false };
  }
  async delete(keys: string | string[]) {
    for (const k of [keys].flat()) this.store.delete(k);
  }
}

function setup(chunks: number) {
  const REVIEW_MEDIA = new Bucket();
  const durationMs = chunks * CHUNK_MS - 30_000;
  REVIEW_MEDIA.set(
    `captions-work/${JOB}/manifest.json`,
    JSON.stringify({ jobId: JOB, videoId: 'v1', durationMs, audio: Array.from({ length: chunks }, (_, i) => ({ key: `captions-work/${JOB}/audio/${String(i).padStart(3, '0')}.mp3`, startMs: i * CHUNK_MS, endMs: Math.min(durationMs, (i + 1) * CHUNK_MS) })) }),
  );
  for (let i = 0; i < chunks; i++) REVIEW_MEDIA.set(`captions-work/${JOB}/audio/${String(i).padStart(3, '0')}.mp3`, `audio-${i}`);
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const sent: Array<{ message: { type: number; payload: CaptionJobPayload & CaptionTranslatePayload }; options?: { delaySeconds?: number } }> = [];
  const env = {
    REPORTS_DB: {} as never,
    REVIEW_MEDIA,
    subtitles: new Bucket(),
    VIDEOS: {
      fetch: async (url: RequestInfo, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        if (!path.endsWith('/cost')) calls.push({ path, body: JSON.parse(String(init?.body)) });
        return new Response('{}', { status: 200 });
      },
    },
    MESSAGE_QUEUE: { send: async (message: never, options?: { delaySeconds?: number }) => void sent.push({ message, ...(options ? { options } : {}) }) },
    INTERNAL_API_KEY: 'internal',
    ERRORS_INGEST_URL: 'https://admin.example/internal/errors',
  };
  return { env, calls, sent, subtitles: env.subtitles };
}

const payload = (over: Partial<CaptionJobPayload> = {}): CaptionJobPayload => ({
  jobId: JOB,
  videoId: 'v1',
  language: 'ar',
  replace: false,
  requestedBy: 'owner',
  audioManifestKey: `captions-work/${JOB}/manifest.json`,
  nextChunk: 0,
  model: '@cf/openai/whisper-large-v3-turbo',
  dailyBudgetUsd: 1,
  requestedAt: '2026-12-20T00:00:00.000Z',
  ...over,
});
const message = (p: unknown, attempts = 1) => ({ body: { id: 'm', type: MessageType.CaptionJob, payload: p }, attempts, ack: jest.fn(), retry: jest.fn() });

/** `perChunk` segments of about 100 characters per 10-minute chunk, one recitation per chunk; `failOnce` throws once on that chunk. */
function speech(perChunk: number, failOnce?: number) {
  const heard: number[] = [];
  let failed = false;
  const asr: CaptionAsr = {
    provider: 'fake',
    async transcribe(audio, _language, _prompt, usage) {
      const chunk = audio.startMs / CHUNK_MS;
      if (chunk === failOnce && !failed) {
        failed = true;
        throw new ProviderError('workers-ai: 3040 capacity', true);
      }
      heard.push(chunk);
      usage.push({ model: '@cf/openai/whisper-large-v3-turbo', inputUnits: Math.ceil(audio.durationMs / 1000), outputUnits: 0 });
      const step = Math.floor(audio.durationMs / perChunk);
      return {
        segments: Array.from({ length: perChunk }, (_, i) => ({
          startMs: audio.startMs + i * step,
          endMs: audio.startMs + (i + 1) * step,
          text: i === 0 ? RECITED : `قال الشيخ في الجزء ${chunk} المقطع ${i} كلامًا طيبًا عن الصبر والشكر وحسن الخلق مع الناس جميعًا في كل وقت`,
        })),
      };
    },
  };
  return { asr, heard };
}

/**
 * Runs every delivery the queue would make, in order: a sent message is the next delivery; a retry
 * delivers the same message again (attempts + 1), up to the queue's last attempt.
 */
async function drainTranscription(env: ReturnType<typeof setup>['env'], sent: ReturnType<typeof setup>['sent'], asr: CaptionAsr, now: () => number) {
  let m = message(payload());
  let deliveries = 0;
  for (;;) {
    deliveries++;
    if (deliveries > 2000) throw new Error('endless job');
    const before = sent.length;
    await processCaptionJobMessages([m], env, undefined, logger, { asr, quranIndex: async () => index, now });
    if (m.retry.mock.calls.length) {
      expect(m.attempts).toBeLessThan(CAPTION_JOB_LAST_ATTEMPT);
      m = message(m.body.payload, m.attempts + 1);
      continue;
    }
    expect(m.ack).toHaveBeenCalled();
    if (sent.length === before) return deliveries;
    m = message(sent.at(-1)!.message.payload);
  }
}

beforeEach(() => {
  (reserveBudget as jest.Mock).mockReset();
  (reserveBudget as jest.Mock).mockResolvedValue(true);
  globalThis.fetch = jest.fn(async () => new Response('{}')) as never;
});

describe('a 6-hour transcription', () => {
  it('runs 36 chunks, waits for the budget over two resets, resumes at the chunk that failed, and keeps every minute', async () => {
    const { env, calls, sent, subtitles } = setup(36);
    const { asr, heard } = speech(40, 17);
    // The day's budget covers 10 chunks: chunks 10, 20 and 30 first wait for the reset
    const waited = new Set<number>();
    (reserveBudget as jest.Mock).mockImplementation(async () => {
      const chunk = heard.length;
      if (chunk % 10 !== 0 || chunk === 0 || waited.has(chunk)) return true;
      waited.add(chunk);
      return false;
    });
    const deliveries = await drainTranscription(env, sent, asr, () => Date.UTC(2026, 11, 20, 12));

    // Every chunk heard once, in order: the failure on chunk 17 was retried there, not from the start
    expect(heard).toEqual(Array.from({ length: 36 }, (_, i) => i));
    // 36 chunks + the draft, 3 budget waits, 1 retry
    expect(deliveries).toBe(36 + 1 + 3 + 1);
    const waits = sent.filter((s) => s.options?.delaySeconds);
    expect(waits).toHaveLength(3);
    // Waits are for the budget only, never a refusal: the job ends ready
    expect(calls.filter((c) => c.body.status === 'waiting_budget').map((c) => c.body.done)).toEqual([10, 20, 30]);
    expect(calls.at(-1)).toEqual({ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'ready', minutesUsed: 360 } });

    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'ar'))!;
    expect(validateCaptionCues(draft.cues).ok).toBe(true);
    expect(draft.cues.at(-1)!.endMs).toBeGreaterThan(6 * HOUR - CHUNK_MS);
    // A recitation per chunk, each a reference
    expect(draft.cues.filter((c) => c.segments.some((s) => s.type === 'quran'))).toHaveLength(36);
  });
});

describe('a 30-hour transcription', () => {
  it('keeps every cue past 24 hours and more text than the old 1.5 million character limit', async () => {
    const { env, calls, sent, subtitles } = setup(180);
    const { asr } = speech(100);
    await drainTranscription(env, sent, asr, () => Date.UTC(2026, 11, 20, 12));
    expect(calls.at(-1)).toEqual({ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'ready', minutesUsed: 1800 } });
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'ar'))!;
    const chars = draft.cues.flatMap((c) => c.segments).reduce((n, s) => n + (s.type === 'speech' ? s.text.length : 0), 0);
    expect(chars).toBeGreaterThan(1_500_000);
    expect(draft.cues.length).toBe(180 * 100);
    expect(draft.cues.at(-1)!.endMs).toBeGreaterThan(29.5 * HOUR);
    expect(draft.cues.filter((c) => c.startMs >= 24 * HOUR).length).toBe(6 * 6 * 100);
  });
});

describe('a long translation', () => {
  it('a 30-hour draft is translated batch by batch, each a delivery of its own, into a draft of the same length', async () => {
    const { env, sent, calls, subtitles } = setup(1);
    const cues = Array.from({ length: 18_000 }, (_, i) => ({ id: `c${i + 1}`, startMs: i * 6000, endMs: i * 6000 + 5000, segments: [{ type: 'speech' as const, text: `قال الشيخ في المقطع ${i} كلامًا طيبًا عن الصبر والشكر` }] }));
    const source: CaptionDraft = { v: 1, videoId: 'v1', language: 'ar', version: 2, kind: 'source', origin: 'transcription', edited: true, cues, createdAt: 'x', updatedAt: 'x', updatedBy: 'owner' };
    subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify(source));
    const batches = batchMaskedCues(maskCues(cues).masked).length;
    expect(batches).toBeGreaterThan(100);

    const tp: CaptionTranslatePayload = { jobId: JOB, videoId: 'v1', sourceLanguage: 'ar', sourceVersion: 2, language: 'en', replace: false, requestedBy: 'owner', nextBatch: 0, provider: 'workers-ai', model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017', fallbackModel: '@cf/google/gemma-4-26b-a4b-it', dailyBudgetUsd: 1, requestedAt: 'x' };
    let m = { body: { id: 'm', type: MessageType.CaptionTranslate, payload: tp as unknown }, attempts: 1, ack: jest.fn(), retry: jest.fn() };
    let deliveries = 0;
    for (;;) {
      deliveries++;
      const before = sent.length;
      await processCaptionTranslateMessages([m], env, undefined, logger, { translator: new FixtureTranslator(), now: () => Date.UTC(2026, 11, 20, 12) + deliveries * 120_000 });
      expect(m.ack).toHaveBeenCalled();
      if (sent.length === before) break;
      m = { body: { id: 'm', type: MessageType.CaptionTranslate, payload: sent.at(-1)!.message.payload }, attempts: 1, ack: jest.fn(), retry: jest.fn() };
    }
    expect(deliveries).toBeGreaterThanOrEqual(batches + 1);
    expect(calls.at(-1)?.body).toMatchObject({ outcome: 'ready' });
    const translated = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(translated.cues).toHaveLength(18_000);
    expect(translated.cues.at(-1)!.startMs).toBe(17_999 * 6000);
  });
});

describe('DeepL request limits', () => {
  it('groups texts by 50 and by request size, in order', () => {
    const texts = Array.from({ length: 160 }, (_, i) => `t${i}`);
    const groups = deeplGroups(texts);
    expect(groups.map((g) => g.length)).toEqual([50, 50, 50, 10]);
    expect(groups.flat()).toEqual(texts);
    const big = deeplGroups(['a'.repeat(20_000), 'b'.repeat(20_000), 'c']);
    expect(big.map((g) => g.length)).toEqual([1, 2]);
  });

  it('a batch of 130 short cues is sent as three requests and answered in order', async () => {
    const saved = { NODE_ENV: process.env.NODE_ENV, CI: process.env.CI, E2E_ENV: process.env.E2E_ENV };
    process.env.NODE_ENV = 'development';
    delete process.env.CI;
    delete process.env.E2E_ENV;
    try {
      const sizes: number[] = [];
      const fake = (async (_url: RequestInfo, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { text: string[] };
        sizes.push(body.text.length);
        return new Response(JSON.stringify({ translations: body.text.map((t) => ({ text: `EN ${t}` })) }), { status: 200 });
      }) as typeof fetch;
      const items = Array.from({ length: 130 }, (_, i) => ({ id: `c${i}`, text: `نعم ${i}`, quran: [] }));
      const usage: Array<{ inputUnits: number }> = [];
      const out = (await new DeepLTranslator('k:fx', {}, fake).translate({ items, context: [] } as never, 'ar', 'en', {}, 'deepl-pro', usage as never)) as Array<{ id: string; text: string }>;
      expect(sizes).toEqual([DEEPL_MAX_TEXTS, DEEPL_MAX_TEXTS, 30]);
      expect(out).toHaveLength(130);
      expect(out[129]).toEqual({ id: 'c129', text: 'EN نعم 129' });
      expect(usage).toHaveLength(3);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
});
