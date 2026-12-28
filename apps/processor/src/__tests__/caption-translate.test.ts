/**
 * Transcript translation in the processor (AUN-CAPTIONS §5.7): one cue batch per delivery, Quran
 * spans kept as references (never machine-translated), a failed check retries the model and then
 * the fallback, the budget wait, and the translated draft. Fixture and fake translators only: no AI.
 */
jest.mock('../moderation/budget', () => ({ isBudgetSpent: jest.fn(async () => false), reserveBudget: jest.fn(async () => true), settleBudget: jest.fn(async () => undefined) }));
jest.mock('../moderation/usage', () => ({ recordUsage: jest.fn(async () => 10) }));

import type { Logger } from '@al-ummah/logger';
import {
  DEEPSEEK_TRANSLATE_MODEL,
  MessageType,
  QuranIndex,
  captionDraftKey,
  captionDraftVersionKey,
  captionVersionKey,
  captionPublishedSourceKey,
  captionSourceWorkKey,
  captionTranslateWorkKey,
  checkTranslatedBatch,
  cueBatchPrompt,
  translationSystemPrompt,
  inspectTranslatedBatch,
  parseJsonArray,
  renderCaptionVtt,
  type CaptionDraft,
  type CaptionTranslatePayload,
} from '@al-ummah/shared-types';
import { miniQuranRows } from './fixtures/quran-mini';
import { isBudgetSpent, reserveBudget, settleBudget } from '../moderation/budget';
import { recordUsage } from '../moderation/usage';
import { BUDGET_RESET_SPREAD_SECONDS, CAPTIONS_FEATURE, CAPTION_JOB_LAST_ATTEMPT } from '../captions/job';
import { TRANSLATE_STEP_MS,
  CAPTION_QUALITY_MAX_ATTEMPTS,
  CAPTION_TRANSLATE_STEPS_PER_MINUTE,
  MAX_BATCH_MODEL_CALLS,
  RATE_LIMIT_MAX_WAITS,
  isCaptionTranslatePayload,
  processCaptionTranslateMessages,
  rateLimitBackoffSeconds,
  readPublishedSource,
  readSource,
} from '../captions/translate';
import * as budgetOrder from '../captions/budget-order';
import * as reviewProvider from '../review/provider';
import { DeepLTranslator, DeeplError, FixtureTranslator, WorkersAiTranslator, deeplKey, resetDeeplFlags, translatorFor, type Translator } from '../captions/translator';
import { sealServiceCredential } from '@al-ummah/shared-types';

const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), job: jest.fn() };

/** ai_rate_minute in memory: the upsert takeModelSlot runs, counting per (scope, minute). */
class MinuteSlots {
  rows = new Map<string, number>();
  prepare(sql: string) {
    const rows = this.rows;
    return {
      bind: (...args: unknown[]) => ({
        first: async () => {
          if (!sql.startsWith('INSERT INTO ai_rate_minute')) throw new Error(`unexpected ${sql}`);
          const key = `${args[0]}:${args[1]}`;
          rows.set(key, (rows.get(key) ?? 0) + 1);
          return { n: rows.get(key) };
        },
        run: async () => ({}),
      }),
    };
  }
}
const logger = log as unknown as Logger;
const JOB = 'job-tr-0000-1111';

class Bucket {
  store = new Map<string, { value: string; etag: string }>();
  n = 0;
  set(key: string, value: string) {
    this.store.set(key, { value, etag: `e${++this.n}` });
  }
  async get(key: string) {
    const v = this.store.get(key);
    return v ? { text: async () => v.value, etag: v.etag } : null;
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

const source = (version = 2): CaptionDraft => ({
  v: 1,
  videoId: 'v1',
  language: 'ar',
  version,
  kind: 'source',
  origin: 'transcription',
  edited: true,
  cues: [
    { id: 'c1', startMs: 0, endMs: 4000, segments: [{ type: 'speech', text: 'قال الشيخ في درس اليوم كلامًا طيبًا' }] },
    { id: 'c2', startMs: 4000, endMs: 9000, segments: [{ type: 'speech', text: 'قال الله تعالى' }, { type: 'quran', range: '112:1:1-112:4:5', status: 'confirmed', heard: 'قل هو الله احد' } as never] },
    { id: 'c3', startMs: 9000, endMs: 12000, segments: [{ type: 'quran', range: '1:1:1-1:1:4', status: 'confirmed' }] },
  ],
  createdAt: '2026-11-14T00:00:00.000Z',
  updatedAt: '2026-11-14T00:00:00.000Z',
  updatedBy: 'owner',
});

function setup(videosStatus: (path: string) => number = () => 200) {
  const subtitles = new Bucket();
  subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify(source()));
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const costs: Array<{ path: string; body: Record<string, unknown> }> = [];
  const sent: Array<{ message: { type: number; payload: CaptionTranslatePayload }; options?: { delaySeconds?: number } }> = [];
  const env = {
    REPORTS_DB: {} as never,
    REVIEW_MEDIA: new Bucket(),
    subtitles,
    VIDEOS: {
      fetch: async (url: RequestInfo, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        (path.endsWith('/cost') ? costs : calls).push({ path, body: JSON.parse(String(init?.body)) });
        return new Response('{}', { status: videosStatus(path) });
      },
    },
    MESSAGE_QUEUE: { send: async (message: never, options?: { delaySeconds?: number }) => void sent.push({ message, ...(options ? { options } : {}) }) },
    INTERNAL_API_KEY: 'internal',
    ERRORS_INGEST_URL: 'https://admin.example/internal/errors',
  };
  return { env, calls, costs, sent, subtitles, media: env.REVIEW_MEDIA };
}

const payload = (over: Partial<CaptionTranslatePayload> = {}): CaptionTranslatePayload => ({
  jobId: JOB,
  videoId: 'v1',
  sourceLanguage: 'ar',
  sourceVersion: 2,
  language: 'en',
  replace: false,
  requestedBy: 'owner',
  nextBatch: 0,
  provider: 'workers-ai',
  model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
  fallbackModel: '@cf/google/gemma-4-26b-a4b-it',
  dailyBudgetUsd: 1,
  requestedAt: '2026-11-14T00:00:00.000Z',
  ...over,
});
const message = (p: unknown = payload(), attempts = 1) => ({ body: { id: 'm', type: MessageType.CaptionTranslate, payload: p }, attempts, ack: jest.fn(), retry: jest.fn() });

/** Answers each call from a list (then repeats the last), recording the models asked. */
const scripted = (answers: Array<(items: Array<{ id: string; text: string }>) => unknown[] | null>): Translator & { models: string[] } => {
  const models: string[] = [];
  return {
    provider: 'workers-ai',
    models,
    async translate(batch, _from, _to, _ctx, model, usage) {
      models.push(model);
      usage.push({ model, inputUnits: 100, outputUnits: 100 });
      const answer = answers[Math.min(models.length - 1, answers.length - 1)]!;
      return answer(batch.items);
    },
  };
};
const good = (items: Array<{ id: string; text: string }>) => items.map((i) => ({ id: i.id, text: `${'The sheikh said kind words today '.slice(0, Math.max(10, i.text.replace(/⟦Q\d+⟧/g, '').length))} ${(i.text.match(/⟦Q\d+⟧/g) ?? []).join(' ')}`.trim() }));

beforeEach(() => {
  (isBudgetSpent as jest.Mock).mockResolvedValue(false);
  (reserveBudget as jest.Mock).mockResolvedValue(true);
  globalThis.fetch = jest.fn(async () => new Response('{}')) as never;
});

async function drain(env: ReturnType<typeof setup>['env'], sent: ReturnType<typeof setup>['sent'], translator: Translator) {
  let m = message();
  for (let i = 0; i < 5; i++) {
    await processCaptionTranslateMessages([m], env, undefined, logger, { translator });
    expect(m.ack).toHaveBeenCalled();
    const next = sent.at(-1);
    if (!next || next.message.payload.nextBatch <= (m.body.payload as CaptionTranslatePayload).nextBatch) break;
    m = message(next.message.payload);
  }
}

describe('caption translate consumer', () => {
  it('translates batch by batch, keeps Quran as references and writes the translation draft', async () => {
    const { env, calls, sent, subtitles, media } = setup();
    await drain(env, sent, new FixtureTranslator());
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft).toMatchObject({ kind: 'translation', origin: 'translation', sourceLanguage: 'ar', sourceVersion: 2, version: 1, edited: false, machine: { provider: 'fixture' } });
    // The Quran segment is the same reference; `heard` (ASR text) never travels
    expect(draft.cues[1]!.segments).toEqual([expect.objectContaining({ type: 'speech' }), { type: 'quran', range: '112:1:1-112:4:5', status: 'confirmed' }]);
    // A Quran-only cue is never sent to a model and stays as it was
    expect(draft.cues[2]!.segments).toEqual([{ type: 'quran', range: '1:1:1-1:1:4', status: 'confirmed' }]);
    expect(JSON.stringify(draft)).not.toContain('قال');
    expect(calls.at(-1)).toEqual({ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'ready', minutesUsed: 0 } });
    expect(calls.map((c) => c.body.status).filter(Boolean)).toEqual(['translating', 'postprocessing']);
    expect(media.read(captionTranslateWorkKey(JOB))).toBeNull();
  });

  it('reports each batch\'s real spend to api-videos; a fixture costs nothing and sends nothing', async () => {
    const paid = setup();
    await drain(paid.env, paid.sent, scripted([good]));
    expect(paid.costs.length).toBeGreaterThan(0);
    for (const c of paid.costs) expect(c).toEqual({ path: `/internal/captions/jobs/${JOB}/cost`, body: { costUsd: expect.closeTo(0.00011, 10) } });
    expect(paid.calls.at(-1)?.body).toMatchObject({ outcome: 'ready' });

    const free = setup();
    await drain(free.env, free.sent, new FixtureTranslator());
    expect(free.costs).toEqual([]);
  });

  it('a lost cost report never stops the translation', async () => {
    const { env, calls, sent } = setup((path) => (path.endsWith('/cost') ? 503 : 200));
    await drain(env, sent, scripted([good]));
    expect(calls.at(-1)?.body).toMatchObject({ outcome: 'ready' });
  });

  it('a failed check retries the model, then the fallback model', async () => {
    const { env, sent, subtitles } = setup();
    const t = scripted([() => null, (items) => items.map((i) => ({ id: i.id, text: 'نص عربي خاطئ تمامًا هنا' })), good]);
    await drain(env, sent, t);
    expect(t.models).toEqual(['@cf/deepseek-ai/deepseek-v4.1-flash-1017', '@cf/deepseek-ai/deepseek-v4.1-flash-1017', '@cf/google/gemma-4-26b-a4b-it']);
    expect(subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!.machine).toMatchObject({ provider: 'workers-ai', model: '@cf/google/gemma-4-26b-a4b-it' });
  });

  it('removes a leaked Quran placeholder from speech without retrying or creating a reference', async () => {
    const { env, sent, subtitles } = setup();
    const speech = 'The sheikh said kind words today';
    const t = scripted([(items) => good(items).map((entry) => entry.id === 'c1'
      ? { ...entry, text: speech + ' ⟦Q1⟧' }
      : entry)]);

    await drain(env, sent, t);

    expect(t.models).toEqual([payload().model]);
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft.cues[0]!.segments).toEqual([{ type: 'speech', text: speech }]);
    expect(draft.cues[0]!.translationNeedsReview).toBeUndefined();
    const item = { id: 'c1', text: 'قال الشيخ', quran: [] };
    expect(checkTranslatedBatch([item], ['⟦Q1⟧'], 'en', 'ar')).toEqual({ ok: false, reason: 'empty' });
    expect(checkTranslatedBatch([item], ['قال الشيخ ⟦Q1⟧'], 'en', 'ar')).toEqual({ ok: false, reason: 'wrong_script' });

    const prompt = cueBatchPrompt({ items: [item], context: [{ ...item, text: 'قال الله ⟦Q1⟧' }] }, 'en');
    expect(prompt).toContain('قال الله');
    expect(prompt).not.toContain('⟦Q1⟧');
    expect(translationSystemPrompt('ar', 'en')).not.toContain('⟦Q1⟧');
  });

  it('keeps a valid cue and retries just the one that lost its Quran token', async () => {
    const { env, sent, subtitles } = setup();
    const asked: string[][] = [];
    const firstText = 'The sheikh said kind words today';
    const t = scripted([
      (items) => {
        asked.push(items.map((i) => i.id));
        return [{ id: 'c1', text: firstText }, { id: 'c2', text: 'Allah the Exalted said' }];
      },
      (items) => {
        asked.push(items.map((i) => i.id));
        return [{ id: 'c2', text: 'Allah the Exalted said ⟦Q1⟧' }];
      },
    ]);
    await drain(env, sent, t);
    expect(asked).toEqual([['c1', 'c2'], ['c2']]);
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft.cues[0]!.segments).toEqual([{ type: 'speech', text: firstText }]);
    expect(draft.cues[1]!.segments).toEqual([
      { type: 'speech', text: 'Allah the Exalted said' },
      { type: 'quran', range: '112:1:1-112:4:5', status: 'confirmed' },
    ]);
  });

  it('retries a batch with too many unresolved cues without saving a draft', async () => {
    const { env, sent, subtitles } = setup();
    const t = scripted([() => null]);
    const m = message();
    await processCaptionTranslateMessages([m], env, undefined, logger, { translator: t });
    expect(t.models).toHaveLength(3);
    expect(m.retry).toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(subtitles.read(captionDraftKey('v1', 'en'))).toBeNull();
  });

  const longReply = 'Allah said ⟦Q1⟧ while explaining the full historical background and scholarly commentary of this chapter in great detail';
  const bestLengthReply = 'Allah said ⟦Q1⟧ while explaining the broader context and meaning of this chapter';
  const extraToken = 'Allah said ⟦Q1⟧ ⟦Q42⟧';
  const sourceSpeech = 'قال الله تعالى';
  const firstCue = { id: 'c1', text: 'The sheikh said kind words today' };
  const secondCue = (text: string | undefined) => text === undefined ? [] : [{ id: 'c2', text }];

  it.each([
    { reason: 'length_ratio', first: longReply, retry: bestLengthReply, fallback: extraToken },
    { reason: 'token_extra', first: extraToken, retry: extraToken, fallback: extraToken },
    { reason: 'token_lost', first: 'Say: He is Allah, the One and Only', retry: 'Allah said', fallback: 'Allah said' },
    { reason: 'wrong_script', first: sourceSpeech + ' ⟦Q1⟧', retry: sourceSpeech + ' ⟦Q1⟧', fallback: sourceSpeech + ' ⟦Q1⟧' },
    { reason: 'length_mismatch' },
    { reason: 'not_json', first: sourceSpeech + ' ⟦Q1⟧', retry: null, fallback: null },
  ])('finishes with one review cue after persistent $reason', async ({ reason, first, retry, fallback }) => {
    const { env, sent, subtitles, calls } = setup();
    const t = scripted([
      () => [firstCue, ...secondCue(first)],
      () => retry === null ? null : secondCue(retry),
      () => fallback === null ? null : secondCue(fallback),
    ]);
    log.warn.mockClear();
    await drain(env, sent, t);
    expect(t.models).toEqual([payload().model, payload().model, payload().fallbackModel]);
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft.cues[0]!.segments).toEqual([{ type: 'speech', text: firstCue.text }]);
    const lengthOnly = reason === 'length_ratio';
    expect(draft.cues[1]).toMatchObject({
      translationNeedsReview: true,
      segments: [
        { type: 'speech', text: lengthOnly ? 'Allah said' : sourceSpeech },
        { type: 'quran', range: '112:1:1-112:4:5', status: 'confirmed' },
        ...(lengthOnly ? [{ type: 'speech', text: 'while explaining the broader context and meaning of this chapter' }] : []),
      ],
    });
    expect(draft.cues[2]!.translationNeedsReview).toBeUndefined();
    expect(calls.at(-1)!.body).toEqual({ outcome: 'ready', minutesUsed: 0, linesNeedingReview: 1 });
    // One line for the batch (not one per cue and call), naming what happened to its cues
    const kept = log.warn.mock.calls.filter(([msg]) => msg === '[Captions] Translated cues kept for review after failing their check');
    expect(kept).toEqual([['[Captions] Translated cues kept for review after failing their check', expect.objectContaining({
      reasons: expect.objectContaining({ [reason]: expect.any(Number) }), keptForReview: 1, fixedByRetry: 0, calls: 3, firstCueIndex: 1,
      model: payload().model, fallbackModel: payload().fallbackModel, srcLen: expect.any(Number),
      outLen: reason === 'length_mismatch' || reason === 'not_json' ? null : expect.any(Number),
      ratio: reason === 'length_mismatch' || reason === 'not_json' ? null : expect.any(Number),
    })]]);
    expect(kept[0]![1].passedFirstTime + kept[0]![1].keptForReview).toBe(kept[0]![1].cues);
    expect(log.debug).toHaveBeenCalledWith('[Captions] Translated cue failed its check', expect.objectContaining({ reason, cueIndex: 1 }));
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/historical background|قال الله|The sheikh/);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['finishes', ['c2', 'c9'], true],
    ['retries', ['c2', 'c3', 'c8', 'c9'], false],
  ] as const)('%s based on the combined review count across batches', async (_case, unresolved, ready) => {
    const { env, sent, subtitles, calls } = setup();
    const original = 'قال الشيخ في درس اليوم كلامًا طيبًا '.repeat(24).trim();
    const english = 'The sheikh said kind words in the lesson today. '.repeat(10).trim();
    const cues = Array.from({ length: 10 }, (_, index) => ({
      id: `c${index + 1}`, startMs: index * 1000, endMs: (index + 1) * 1000,
      segments: [{ type: 'speech', text: original }],
    }));
    subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify({ ...source(), cues }));
    const t = scripted([(items) => items.map(({ id }) => ({ id, text: unresolved.some((candidate) => candidate === id) ? original : english }))]);
    await processCaptionTranslateMessages([message()], env, undefined, logger, { translator: t });
    const next = message(sent[0]!.message.payload);
    await processCaptionTranslateMessages([next], env, undefined, logger, { translator: t });
    if (ready) {
      await processCaptionTranslateMessages([message(sent[1]!.message.payload)], env, undefined, logger, { translator: t });
      const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
      expect(draft.cues.filter((cue) => cue.translationNeedsReview).map((cue) => cue.id)).toEqual(unresolved);
      expect(calls.at(-1)!.body).toEqual({ outcome: 'ready', minutesUsed: 0, linesNeedingReview: 2 });
    } else {
      expect(next.retry).toHaveBeenCalled();
      expect(subtitles.read(captionDraftKey('v1', 'en'))).toBeNull();
      expect(globalThis.fetch).not.toHaveBeenCalled();

      await processCaptionTranslateMessages([message(next.body.payload, CAPTION_JOB_LAST_ATTEMPT)], env, undefined, logger, { translator: t });
      expect(calls.at(-1)!.body).toEqual({ outcome: 'failed', error: 'translation_failed' });
      const report = JSON.parse(String((globalThis.fetch as jest.Mock).mock.calls.at(-1)[1].body));
      expect(report.events[0].message).toContain('4 of 10 speech cues');
      expect(report.events[0].action).toMatchObject({
        key: `caption-job:${JOB}`,
        title: 'Caption translation failed quality checks',
        retry: { path: '/internal/captions/jobs/retry', body: { jobId: JOB } },
      });
    }
  });

  it('resumes a stored batch after a failed enqueue and finishes the same draft after a failed report', async () => {
    let failFinish = true;
    const { env, sent, subtitles, calls } = setup((path) => path.endsWith('/finish') && failFinish ? 502 : 200);
    const send = env.MESSAGE_QUEUE.send;
    env.MESSAGE_QUEUE.send = jest.fn(send).mockRejectedValueOnce(new Error('queue unavailable'));
    const t = scripted([() => [firstCue, ...secondCue(extraToken)], () => secondCue(extraToken)]);

    const initial = message();
    await processCaptionTranslateMessages([initial], env, undefined, logger, { translator: t });
    expect(initial.retry).toHaveBeenCalled();
    const redelivered = message();
    await processCaptionTranslateMessages([redelivered], env, undefined, logger, { translator: t });
    expect(redelivered.ack).toHaveBeenCalled();
    const followup = sent[0]!.message.payload;

    const finish = message(followup);
    await processCaptionTranslateMessages([finish], env, undefined, logger, { translator: t });
    expect(finish.retry).toHaveBeenCalled();
    const stored = subtitles.store.get(captionDraftKey('v1', 'en'));
    failFinish = false;
    await processCaptionTranslateMessages([message(followup)], env, undefined, logger, { translator: t });
    expect(subtitles.store.get(captionDraftKey('v1', 'en'))).toEqual(stored);
    expect(calls.at(-1)!.body).toEqual({ outcome: 'ready', minutesUsed: 0, linesNeedingReview: 1 });

    await processCaptionTranslateMessages([message(followup)], env, undefined, logger, { translator: t });
    expect(t.models).toHaveLength(3);
  });

  it('waits quietly for the budget reset when the caption budget is spent: no admin report per attempt', async () => {
    const { env, sent, calls } = setup();
    (reserveBudget as jest.Mock).mockResolvedValue(false);
    const m = message(payload({ rateLimitWaits: 2 }));
    const now = Date.UTC(2026, 11, 1, 13, 30, 0);
    await processCaptionTranslateMessages([m], env, undefined, logger, { translator: new FixtureTranslator(), now: () => now });
    expect(m.ack).toHaveBeenCalled();
    // 10.5 h to 00:00 UTC plus part of the spread, capped at the queue's 12 h; the old wait was 1 h
    const delay = sent[0]!.options!.delaySeconds!;
    expect(delay).toBeGreaterThanOrEqual(10.5 * 3600 + 60);
    expect(delay).toBeLessThanOrEqual(Math.min(43_200, 10.5 * 3600 + 60 + BUDGET_RESET_SPREAD_SECONDS));
    expect(sent[0]!.message.payload.nextBatch).toBe(0);
    expect(sent[0]!.message.payload).not.toHaveProperty('rateLimitWaits');
    expect(calls[0]!.body).toEqual({ status: 'waiting_budget', done: 0, total: 1 });
    // No needs-action report: budget-notice.ts keeps one item a day with the count
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('a rate-limited model call waits with backoff and jitter instead of failing the job (prod 2026-12-01: 147 jobs failed on 3021)', async () => {
    const { env, sent, calls } = setup();
    const limited: Translator = {
      provider: 'workers-ai',
      translate: async () => {
        throw new reviewProvider.ProviderError('@cf/deepseek-ai/deepseek-v4.1-flash-1017: 3021: rate limiting: inference request per min rate reached', true, true);
      },
    };
    // Even on the queue's last attempt a rate limit is not a failure while waits remain
    const m = message(payload(), CAPTION_JOB_LAST_ATTEMPT);
    await processCaptionTranslateMessages([m], env, undefined, logger, { translator: limited });
    expect(m.ack).toHaveBeenCalled();
    expect(m.retry).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message.payload).toMatchObject({ nextBatch: 0, rateLimitWaits: 1 });
    expect(sent[0]!.options!.delaySeconds).toBeGreaterThanOrEqual(30);
    expect(sent[0]!.options!.delaySeconds).toBeLessThanOrEqual(60);
    expect(calls.some((c) => c.path.endsWith('/finish'))).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    // Waits used up: the job fails and the admin is flagged with a Retry
    const last = message(payload({ rateLimitWaits: RATE_LIMIT_MAX_WAITS }), 1);
    await processCaptionTranslateMessages([last], env, undefined, logger, { translator: limited });
    expect(last.ack).toHaveBeenCalled();
    expect(last.retry).not.toHaveBeenCalled();
    expect(calls.at(-1)).toEqual({ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'failed', error: 'translation_failed' } });
    const report = JSON.parse(String((globalThis.fetch as jest.Mock).mock.calls.at(-1)[1].body));
    expect(report.events[0].action).toMatchObject({ key: `caption-job:${JOB}`, title: 'Caption translation failed' });
    expect(report.events[0].extra).toMatchObject({ rateLimitWaits: RATE_LIMIT_MAX_WAITS });
  });

  it('a cue a retry fixes is one info line, not a warning', async () => {
    const { env, sent, subtitles } = setup();
    const t = scripted([
      (items) => good(items).map((entry) => (entry.id === 'c2' ? { ...entry, text: longReply } : entry)),
      good,
    ]);
    log.warn.mockClear();
    log.info.mockClear();
    await drain(env, sent, t);
    expect(t.models).toEqual([payload().model, payload().model]);
    expect(subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!.cues.every((cue) => !cue.translationNeedsReview)).toBe(true);
    expect(log.warn).not.toHaveBeenCalledWith('[Captions] Translated cues kept for review after failing their check', expect.anything());
    expect(log.info).toHaveBeenCalledWith('[Captions] Translated cues passed their check on retry', expect.objectContaining({
      cues: 2, passedFirstTime: 1, fixedByRetry: 1, keptForReview: 0, reasons: { length_ratio: 1 }, calls: 2,
    }));
  });

  it('keeps the cues that passed when a later call fails, so the retry pays only for the rest', async () => {
    const { env, sent, subtitles, media } = setup();
    const asked: string[][] = [];
    let call = 0;
    const flaky: Translator = {
      provider: 'workers-ai',
      async translate(batch, _from, _to, _ctx, model, usage) {
        asked.push(batch.items.map((i) => i.id));
        usage.push({ model, inputUnits: 100, outputUnits: 100 });
        call++;
        // Pass 1 answers c1 well and c2 too long; the retry of c2 hits the model's rate limit
        if (call === 1) return good(batch.items).map((entry) => (entry.id === 'c2' ? { ...entry, text: longReply } : entry));
        if (call === 2) throw new reviewProvider.ProviderError(`${model}: 3021: rate limiting: inference request per min rate reached`, true, true);
        return good(batch.items);
      },
    };
    const m = message();
    await processCaptionTranslateMessages([m], env, undefined, logger, { translator: flaky });
    expect(m.ack).toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message.payload).toMatchObject({ nextBatch: 0, rateLimitWaits: 1 });
    expect(Object.keys(media.read<{ texts: Record<string, string> }>(captionTranslateWorkKey(JOB))!.texts)).toEqual(['c1']);

    await drain(env, sent, flaky);
    expect(asked).toEqual([['c1', 'c2'], ['c2'], ['c2']]);
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft.cues.every((cue) => !cue.translationNeedsReview)).toBe(true);
  });

  it('rate-limit backoff doubles from a minute to 30 min, jittered over its upper half', () => {
    expect(rateLimitBackoffSeconds(0, () => 0)).toBe(30);
    expect(rateLimitBackoffSeconds(0, () => 1)).toBe(60);
    expect(rateLimitBackoffSeconds(3, () => 0)).toBe(240);
    expect(rateLimitBackoffSeconds(10, () => 1)).toBe(1800);
    const spread = new Set(Array.from({ length: 50 }, () => rateLimitBackoffSeconds(2)));
    expect(spread.size).toBeGreaterThan(5);
  });

  it('a step past the minute\'s share of model calls waits for its minute without calling the model', async () => {
    const { env, sent, calls } = setup();
    const db = new MinuteSlots();
    const translator = scripted([good]);
    const now = Date.UTC(2026, 11, 1, 2, 28, 10);
    for (let i = 0; i < 3; i++) {
      // Three different jobs arriving in the same minute
      await processCaptionTranslateMessages([message(payload({ jobId: `job-tr-0000-222${i}` }))], { ...env, REPORTS_DB: db as never }, undefined, logger, { translator, now: () => now, stepsPerMinute: 2 });
    }
    // Two steps ran this minute; the third waits for the next one (50 s left, plus up to a minute)
    expect(translator.models).toHaveLength(2);
    const paced = sent.at(-1)!;
    expect(paced.message.payload.nextBatch).toBe(0);
    expect(paced.options!.delaySeconds).toBeGreaterThanOrEqual(50);
    expect(paced.options!.delaySeconds).toBeLessThan(110);
    expect(calls.filter((c) => c.body.status === 'translating')).toHaveLength(2);
    expect(CAPTION_TRANSLATE_STEPS_PER_MINUTE).toBeLessThanOrEqual(30);
  });

  it('an imported translation checks and reserves the budget only up to the cap less the people’s share; a person’s up to the whole cap', async () => {
    const capsOf = async (over: Partial<CaptionTranslatePayload>) => {
      const { env } = setup();
      (isBudgetSpent as jest.Mock).mockClear();
      (reserveBudget as jest.Mock).mockClear();
      await processCaptionTranslateMessages([message(payload(over))], env, undefined, logger, { translator: scripted([good]) });
      return [(isBudgetSpent as jest.Mock).mock.calls[0]![1] as number, (reserveBudget as jest.Mock).mock.calls[0]![1] as number];
    };
    const [spentCap, reserveCap] = await capsOf({ origin: 'person' });
    expect(spentCap).toBe(reserveCap);
    const imported = await capsOf({ origin: 'import', requestedBy: 'usr_admin' });
    expect(imported[0]).toBeCloseTo(spentCap * 0.8, 6);
    expect(imported[1]).toBeCloseTo(reserveCap * 0.8, 6);
  });

  it('skips model pacing writes when budget is already spent or when using DeepL, and takes slot lazily on DeepL Workers AI fallback (saving validated cues)', async () => {
    const { env, sent, calls, media } = setup();
    const db = new MinuteSlots();
    const translator = scripted([good]);
    const now = Date.UTC(2026, 11, 1, 2, 28, 10);

    (isBudgetSpent as jest.Mock).mockResolvedValueOnce(true);
    await processCaptionTranslateMessages([message(payload({ jobId: 'job-tr-0000-3331' }))], { ...env, REPORTS_DB: db as never }, undefined, logger, { translator, now: () => now, stepsPerMinute: 1 });
    expect(db.rows.size).toBe(0);
    expect(calls.at(-1)!.body.status).toBe('waiting_budget');
    expect(sent.at(-1)!.options!.delaySeconds).toBeGreaterThanOrEqual(60);

    const deeplOk: Translator = { provider: 'deepl', translate: translator.translate };
    await processCaptionTranslateMessages([message(payload({ jobId: 'job-tr-0000-3332', provider: 'deepl', model: 'deepl-pro' }))], { ...env, REPORTS_DB: db as never }, undefined, logger, { translator: deeplOk, now: () => now, stepsPerMinute: 1 });
    expect(db.rows.size).toBe(0);
    expect(translator.models).toEqual(['deepl-pro']);

    // DeepL fails both attempts and falls back to Workers AI (Pass 3):
    // 1) Takes a lazy Workers AI slot and calls fallback translator
    const fallbackTranslate = jest.fn(async (batch) => good(batch.items));
    const fallbackTranslator: Translator = { provider: 'workers-ai', translate: fallbackTranslate };
    const deeplFailing: Translator = {
      provider: 'deepl',
      translate: async () => [{ id: 'c1', text: 'bad' }],
    };
    await processCaptionTranslateMessages(
      [message(payload({ jobId: 'job-tr-0000-3333', provider: 'deepl', model: 'deepl-pro' }))],
      { ...env, REPORTS_DB: db as never },
      undefined,
      logger,
      { translator: deeplFailing, fallbackTranslator, now: () => now, stepsPerMinute: 1 },
    );
    expect(db.rows.size).toBe(1);
    expect(fallbackTranslate).toHaveBeenCalledTimes(1);

    // 2) Next DeepL fallback in the same minute translates c1 cleanly, leaves c2 unresolved -> gets paced before calling Workers AI,
    // saving c1 so the retry only asks for c2.
    fallbackTranslate.mockClear();
    const deeplAsked: string[][] = [];
    const deeplPartial: Translator = {
      provider: 'deepl',
      translate: async (batch) => {
        deeplAsked.push(batch.items.map((item) => item.id));
        return batch.items.map((item) => (item.id === 'c1' ? good([item])[0]! : { id: item.id, text: 'bad' }));
      },
    };
    const pacedMsg = message(payload({ jobId: 'job-tr-0000-3334', provider: 'deepl', model: 'deepl-pro' }));
    await processCaptionTranslateMessages(
      [pacedMsg],
      { ...env, REPORTS_DB: db as never },
      undefined,
      logger,
      { translator: deeplPartial, fallbackTranslator, now: () => now, stepsPerMinute: 1 },
    );
    expect(fallbackTranslate).not.toHaveBeenCalled();
    expect(pacedMsg.ack).toHaveBeenCalled();
    expect(pacedMsg.retry).not.toHaveBeenCalled();
    expect(sent.at(-1)!.options!.delaySeconds).toBeGreaterThanOrEqual(50);

    // Retry in the next minute skips c1 (saved before pacing) and asks only for unresolved c2
    const asksBeforeRetry = deeplAsked.length;
    await processCaptionTranslateMessages(
      [message(sent.at(-1)!.message.payload)],
      { ...env, REPORTS_DB: db as never },
      undefined,
      logger,
      { translator: deeplPartial, fallbackTranslator, now: () => now + 60_000, stepsPerMinute: 1 },
    );
    expect(deeplAsked[asksBeforeRetry]).toEqual(['c2']);
    expect(media.read(captionTranslateWorkKey('job-tr-0000-3334'))).toMatchObject({
      batchesDone: 1,
      texts: { c1: expect.any(String), c2: expect.any(String) },
    });
  });

  it('starts no call after its share of the queue run; the retry asks only for what is missing', async () => {
    const { env, media } = setup();
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    const asked: string[][] = [];
    const slow: Translator = {
      provider: 'workers-ai',
      translate: async (batch) => {
        asked.push(batch.items.map((item) => item.id));
        clock.mockReturnValue(start + TRANSLATE_STEP_MS);
        return batch.items.map((item) => (item.id === 'c1' ? good([item])[0]! : { id: item.id, text: 'bad' }));
      },
    };
    const first = message();
    await processCaptionTranslateMessages([first], env, undefined, logger, { translator: slow });
    clock.mockRestore();
    expect(asked).toHaveLength(1);
    expect(first.retry).toHaveBeenCalledTimes(1);
    expect(media.read(captionTranslateWorkKey(JOB))).toMatchObject({ batchesDone: 0, texts: { c1: expect.any(String) } });
    await processCaptionTranslateMessages([message(payload(), 2)], env, undefined, logger, { translator: slow });
    expect(asked[1]).not.toContain('c1');
  });

  it('validates the rate-limit count in the payload', () => {
    expect(isCaptionTranslatePayload(payload({ rateLimitWaits: 3 }))).toBe(true);
    expect(isCaptionTranslatePayload(payload({ rateLimitWaits: -1 }))).toBe(false);
    expect(isCaptionTranslatePayload(payload({ rateLimitWaits: RATE_LIMIT_MAX_WAITS + 1 }))).toBe(false);
  });

  it('source edited and its version not kept → source_changed; the kept copy of a published version is used', async () => {
    const one = setup();
    one.subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify(source(3)));
    await processCaptionTranslateMessages([message()], one.env, undefined, logger, { translator: new FixtureTranslator() });
    expect(one.calls.at(-1)!.body).toEqual({ outcome: 'failed', error: 'source_changed' });

    const two = setup();
    two.subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify(source(3)));
    two.subtitles.set(captionDraftVersionKey('v1', 'ar', 2), JSON.stringify(source(2)));
    expect((await readSource(two.subtitles, payload()))!.version).toBe(2);
  });

  it('an existing draft in the target language is kept unless replace was asked', async () => {
    const one = setup();
    one.subtitles.set(captionDraftKey('v1', 'en'), JSON.stringify({ ...source(4), language: 'en' }));
    await drain(one.env, one.sent, new FixtureTranslator());
    expect(one.calls.at(-1)!.body).toEqual({ outcome: 'failed', error: 'draft_exists' });

    const two = setup();
    two.subtitles.set(captionDraftKey('v1', 'en'), JSON.stringify({ ...source(4), language: 'en' }));
    const m = message(payload({ replace: true }));
    await processCaptionTranslateMessages([m], two.env, undefined, logger, { translator: new FixtureTranslator() });
    await processCaptionTranslateMessages([message(two.sent[0]!.message.payload)], two.env, undefined, logger, { translator: new FixtureTranslator() });
    expect(two.subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))).toMatchObject({ kind: 'translation', version: 5 });
  });

  it('a run with a version writes that version, named after the one it came from; the language\'s others stay', async () => {
    const { env, sent, subtitles, calls, media } = setup();
    const [versionId, sourceVersionId] = ['cv_01KCJ00000000000000000000B', 'cv_01KCJ00000000000000000000A'];
    const older = JSON.stringify({ ...source(4), language: 'en' });
    subtitles.set(captionDraftKey('v1', 'en'), older);
    // api-videos copied the version's text when the run started: later edits, or its deletion, change nothing
    subtitles.store.delete(captionDraftKey('v1', 'ar'));
    media.set(captionSourceWorkKey(JOB), JSON.stringify(source(2)));
    let m = message(payload({ versionId, sourceVersionId, source: 'published' }));
    for (let i = 0; i < 10; i++) {
      await processCaptionTranslateMessages([m], env, undefined, logger, { translator: new FixtureTranslator() });
      const next = sent.at(-1);
      if (!next || next.message.payload.nextBatch <= (m.body.payload as CaptionTranslatePayload).nextBatch) break;
      m = message(next.message.payload);
    }
    expect(subtitles.read(captionVersionKey('v1', 'en', versionId))).toMatchObject({ versionId, sourceVersionId, sourceVersion: 2, sourceLanguage: 'ar', kind: 'translation', version: 1 });
    expect(subtitles.store.get(captionDraftKey('v1', 'en'))!.value).toBe(older);
    expect(calls.at(-1)!.body).toMatchObject({ outcome: 'ready' });
    expect(isCaptionTranslatePayload(payload({ sourceVersionId: '../x' }))).toBe(false);
  });

  it('stops quietly when api-videos says the job was cancelled', async () => {
    const { env, sent } = setup(() => 409);
    const m = message();
    await processCaptionTranslateMessages([m], env, undefined, logger, { translator: new FixtureTranslator() });
    expect(m.ack).toHaveBeenCalled();
    expect(m.retry).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it('the last attempt fails the job and flags the admin with a Retry', async () => {
    const { env, calls } = setup();
    const broken: Translator = { provider: 'workers-ai', translate: async () => { throw new Error('capacity'); } };
    const last = message(payload(), CAPTION_JOB_LAST_ATTEMPT);
    await processCaptionTranslateMessages([last], env, undefined, logger, { translator: broken });
    expect(last.ack).toHaveBeenCalled();
    expect(calls.at(-1)).toEqual({ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'failed', error: 'translation_failed' } });
    const report = JSON.parse(String((globalThis.fetch as jest.Mock).mock.calls.at(-1)[1].body));
    expect(report.events[0].action).toMatchObject({ key: `caption-job:${JOB}`, title: 'Caption translation failed', retry: { path: '/internal/captions/jobs/retry', body: { jobId: JOB } } });
  });

  it('splits a rejected large batch into smaller sub-batches and per-cue fallback without re-sending valid cues', async () => {
    const { env, sent, subtitles } = setup();
    const cues = Array.from({ length: 8 }, (_, i) => ({
      id: `c${i + 1}`,
      startMs: i * 1000,
      endMs: (i + 1) * 1000,
      segments: [{ type: 'speech' as const, text: `قال الشيخ كلمة طيبة رقم ${i + 1}` }],
    }));
    subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify({ ...source(), cues }));
    const asked: Array<{ model: string; ids: string[]; contextIds: string[] }> = [];
    const translator: Translator = {
      provider: 'workers-ai',
      async translate(batch, _from, _to, _ctx, model, usage) {
        usage.push({ model, inputUnits: 100, outputUnits: 100 });
        asked.push({ model, ids: batch.items.map((i) => i.id), contextIds: batch.context.map((c) => c.id) });
        // Pass 1 (all 8 cues): malformed JSON
        if (batch.items.length === 8) return null;
        // Pass 2 half 1 (c1..c4): all pass
        if (batch.items.length === 4 && batch.items[0]!.id === 'c1') return good(batch.items);
        // Pass 2 half 2 (c5..c8): c5 and c6 pass, c7 and c8 fail wrong_script
        if (batch.items.length === 4 && batch.items[0]!.id === 'c5') {
          return batch.items.map((item) => (item.id === 'c7' || item.id === 'c8' ? { id: item.id, text: item.text } : good([item])[0]!));
        }
        // Pass 3 fallback: per-cue calls for c7 and c8
        return good(batch.items);
      },
    };
    await drain(env, sent, translator);
    expect(asked.map(({ model, ids }) => ({ model, ids }))).toEqual([
      { model: payload().model, ids: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'] },
      { model: payload().model, ids: ['c1', 'c2', 'c3', 'c4'] },
      { model: payload().model, ids: ['c5', 'c6', 'c7', 'c8'] },
      { model: payload().fallbackModel, ids: ['c7'] },
      { model: payload().fallbackModel, ids: ['c8'] },
    ]);
    // Per-cue fallback receives the immediately preceding cues as local context
    expect(asked[3]!.contextIds).toEqual(['c4', 'c5', 'c6']);
    expect(asked[4]!.contextIds).toEqual(['c5', 'c6', 'c7']);
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft.cues).toHaveLength(8);
    expect(draft.cues.every((c) => !c.translationNeedsReview)).toBe(true);
  });

  it('persists already-validated cues across queue retries and only reserves budget for unresolved cues', async () => {
    const { env, sent, subtitles } = setup();
    const cues = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i + 1}`,
      startMs: i * 1000,
      endMs: (i + 1) * 1000,
      segments: [{ type: 'speech' as const, text: `قال الشيخ كلمة طيبة في درس اليوم رقم ${i + 1}` }],
    }));
    subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify({ ...source(), cues }));
    const asked: string[][] = [];
    let attempt = 1;
    const translator: Translator = {
      provider: 'workers-ai',
      async translate(batch, _from, _to, _ctx, model, usage) {
        usage.push({ model, inputUnits: 100, outputUnits: 100 });
        asked.push(batch.items.map((i) => i.id));
        if (attempt === 1) {
          // Only c1 and c2 pass on delivery 1; c3..c6 fail (4 > reviewLimit 3)
          return batch.items.map((item) => (item.id === 'c1' || item.id === 'c2' ? good([item])[0]! : { id: item.id, text: item.text }));
        }
        return good(batch.items);
      },
    };
    (reserveBudget as jest.Mock).mockClear();
    (recordUsage as jest.Mock).mockClear();
    (settleBudget as jest.Mock).mockClear();

    const first = message(payload(), 1);
    await processCaptionTranslateMessages([first], env, undefined, logger, { translator });
    expect(first.retry).toHaveBeenCalled();
    // Every retry call in delivery 1 was recorded against the captions budget
    expect((recordUsage as jest.Mock).mock.calls.length).toBe(asked.length);
    expect((recordUsage as jest.Mock).mock.calls.every((call) => call[2].feature === CAPTIONS_FEATURE)).toBe(true);
    expect(settleBudget).toHaveBeenCalledTimes(1);

    const callsBeforeRetry = asked.length;
    attempt = 2;
    const second = message(payload(), 2);
    await processCaptionTranslateMessages([second], env, undefined, logger, { translator });
    expect(second.ack).toHaveBeenCalled();
    // Delivery 2 only asked for the 4 unresolved cues, never re-translating c1 or c2
    expect(asked[callsBeforeRetry]).toEqual(['c3', 'c4', 'c5', 'c6']);
    // Budget estimate for delivery 2 is smaller than delivery 1 because c1 and c2 are already done
    const firstEstimate = (reserveBudget as jest.Mock).mock.calls[0]![2] as number;
    const secondEstimate = (reserveBudget as jest.Mock).mock.calls[1]![2] as number;
    expect(secondEstimate).toBeLessThan(firstEstimate);
    // Finish step produces the complete 6-cue draft
    await processCaptionTranslateMessages([message(sent[0]!.message.payload)], env, undefined, logger, { translator });
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft.cues).toHaveLength(6);
    expect(draft.cues.every((c) => !c.translationNeedsReview)).toBe(true);
  });

  it('bounds model calls, step neuron spend, and quality queue retries when checks keep failing', async () => {
    // 1. Hard call cap on a large batch that always returns malformed JSON
    const one = setup();
    const bigCues = Array.from({ length: 16 }, (_, i) => ({
      id: `c${i + 1}`,
      startMs: i * 1000,
      endMs: (i + 1) * 1000,
      segments: [{ type: 'speech' as const, text: `قال الشيخ كلمة طيبة رقم ${i + 1}` }],
    }));
    one.subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify({ ...source(), cues: bigCues }));
    const alwaysNull = scripted([() => null]);
    const m1 = message(payload(), 1);
    await processCaptionTranslateMessages([m1], one.env, undefined, logger, { translator: alwaysNull });
    expect(alwaysNull.models.length).toBeLessThanOrEqual(MAX_BATCH_MODEL_CALLS);
    expect(m1.retry).toHaveBeenCalled();

    // Quality failures give up at CAPTION_QUALITY_MAX_ATTEMPTS instead of burning all 4 queue attempts
    const m2 = message(payload(), CAPTION_QUALITY_MAX_ATTEMPTS);
    await processCaptionTranslateMessages([m2], one.env, undefined, logger, { translator: alwaysNull });
    expect(m2.ack).toHaveBeenCalled();
    expect(m2.retry).not.toHaveBeenCalled();
    expect(one.calls.at(-1)!.body).toEqual({ outcome: 'failed', error: 'translation_failed' });

    // 2. Step neuron cap stops retries immediately once the reserved estimate is spent
    const two = setup();
    two.subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify({ ...source(), cues: bigCues }));
    const calls: string[] = [];
    const expensiveBroken: Translator = {
      provider: 'workers-ai',
      async translate(_batch, _from, _to, _ctx, model, usage) {
        calls.push(model);
        // Simulate a runaway high-token completion that already exhausts the batch reservation
        usage.push({ model, inputUnits: 50_000, outputUnits: 50_000 });
        return null;
      },
    };
    const m3 = message(payload(), 1);
    await processCaptionTranslateMessages([m3], two.env, undefined, logger, { translator: expensiveBroken });
    expect(calls).toHaveLength(1);
    expect(m3.retry).toHaveBeenCalled();
  });

  it('translates short Arabic cues that naturally expand to 55 chars on the first call without retries', async () => {
    const { env, sent, subtitles } = setup();
    const shortSource: CaptionDraft = {
      ...source(),
      cues: [
        { id: 'c1', startMs: 0, endMs: 2000, segments: [{ type: 'speech', text: 'سبحان الله' }] },
        { id: 'c2', startMs: 2000, endMs: 4000, segments: [{ type: 'speech', text: 'عليه الصلاة' }] },
      ],
    };
    subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify(shortSource));
    log.warn.mockClear();
    log.info.mockClear();
    const t = scripted([
      () => [
        { id: 'c1', text: 'Glory and praise be to Allah above every imperfection!!' }, // 55 chars for 10-char source (ratio 5.5)
        { id: 'c2', text: 'May peace and blessings of Allah be upon the Messenger.' }, // 55 chars for 11-char source
      ],
    ]);
    await drain(env, sent, t);
    expect(t.models).toEqual([payload().model]);
    expect(log.warn).not.toHaveBeenCalledWith('[Captions] Translated cues kept for review after failing their check', expect.anything());
    expect(log.info).not.toHaveBeenCalledWith('[Captions] Translated cues passed their check on retry', expect.anything());
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft.cues.every((c) => !c.translationNeedsReview)).toBe(true);
  });

  it('sends a cue whose id matches an Object.prototype key (constructor) to the model', async () => {
    const { env, sent, subtitles } = setup();
    subtitles.set(captionDraftKey('v1', 'ar'), JSON.stringify({
      ...source(),
      cues: [
        { id: 'c1', startMs: 0, endMs: 2000, segments: [{ type: 'speech', text: 'قال الشيخ كلمة طيبة' }] },
        { id: 'constructor', startMs: 2000, endMs: 4000, segments: [{ type: 'speech', text: 'في درس الغد' }] },
      ],
    }));
    const asked: string[][] = [];
    const t = scripted([(items) => {
      asked.push(items.map((i) => i.id));
      return items.map((i) => ({ id: i.id, text: i.id === 'c1' ? 'The sheikh said a kind word' : 'In tomorrow’s lesson' }));
    }]);
    await drain(env, sent, t);
    expect(asked[0]).toEqual(['c1', 'constructor']);
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft.cues[1]!.segments).toEqual([{ type: 'speech', text: 'In tomorrow’s lesson' }]);
  });

  it('DeepL refusing the key flags the admin once (Retry tests the key) and the job goes on with Workers AI (DEEPL-KEY)', async () => {
    resetDeeplFlags();
    const { env, sent, subtitles } = setup();
    const deeplCalls: number[] = [];
    const refused: Translator = { provider: 'deepl', translate: async () => { deeplCalls.push(1); throw new DeeplError(403); } };
    const fallback = scripted([good]);
    let m = message(payload({ provider: 'deepl', model: 'deepl-pro' }));
    for (let i = 0; i < 5; i++) {
      await processCaptionTranslateMessages([m], env, undefined, logger, { translator: refused, fallbackTranslator: fallback });
      expect(m.ack).toHaveBeenCalled();
      const next = sent.at(-1);
      if (!next || next.message.payload.nextBatch <= (m.body.payload as CaptionTranslatePayload).nextBatch) break;
      m = message(next.message.payload);
    }
    // One DeepL try per batch, then straight to the Workers AI fallback model (no second DeepL try)
    expect(deeplCalls.length).toBeGreaterThan(0);
    expect(fallback.models.every((model) => model === '@cf/google/gemma-4-26b-a4b-it')).toBe(true);
    expect(subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!.machine).toMatchObject({ provider: 'workers-ai', model: '@cf/google/gemma-4-26b-a4b-it' });
    const reports = (globalThis.fetch as jest.Mock).mock.calls.map((c) => JSON.parse(String(c[1].body))).filter((b) => b.events?.[0]?.action?.key === 'deepl-key');
    expect(reports).toHaveLength(1);
    expect(reports[0].events[0].action).toMatchObject({ key: 'deepl-key', source: 'ai', title: 'DeepL refused the API key', itemUrl: '/captions-settings/deepl-key', retry: { kind: 'builtin', handler: 'deepl-key-test' } });
  });

  it('used-up DeepL characters (456) flag the admin; a DeepL outage (503) only falls back', async () => {
    resetDeeplFlags();
    for (const status of [456, 503]) {
      (globalThis.fetch as jest.Mock).mockClear();
      const { env, sent } = setup();
      const failing: Translator = { provider: 'deepl', translate: async () => { throw new DeeplError(status); } };
      const m = message(payload({ provider: 'deepl', model: 'deepl-pro' }));
      await processCaptionTranslateMessages([m], env, undefined, logger, { translator: failing, fallbackTranslator: scripted([good]) });
      expect(m.ack).toHaveBeenCalled();
      expect(sent.at(-1)!.message.payload.nextBatch).toBe(1);
      const flagged = (globalThis.fetch as jest.Mock).mock.calls.map((c) => JSON.parse(String(c[1].body))).filter((b) => b.events?.[0]?.action?.key === 'deepl-key');
      expect(flagged.map((b) => b.events[0].action.title)).toEqual(status === 456 ? ["DeepL's character limit is used up"] : []);
    }
  });

  it('validates the payload', () => {
    expect(isCaptionTranslatePayload(payload())).toBe(true);
    expect(isCaptionTranslatePayload(payload({ language: 'ar' }))).toBe(false);
    expect(isCaptionTranslatePayload(payload({ model: 'https://evil' }))).toBe(false);
    expect(isCaptionTranslatePayload(payload({ sourceVersion: 0 }))).toBe(false);
    expect(isCaptionTranslatePayload(payload({ source: 'published' }))).toBe(true);
    expect(isCaptionTranslatePayload(payload({ source: 'draft' }))).toBe(true);
    expect(isCaptionTranslatePayload(payload({ source: 'elsewhere' as never }))).toBe(false);
  });
});

describe('translating a published track (TA-20)', () => {
  const index = new QuranIndex(QuranIndex.build(miniQuranRows(), 'v-test', new Date().toISOString()));
  /** An imported sidecar as stored: speech, then Al-Ikhlas recited in full (no markers: it is a file). */
  const SIDECAR = ['WEBVTT', '', '1', '00:00:00.000 --> 00:00:04.000', '‏قال الشيخ في درس اليوم كلامًا طيبًا', '', '2', '00:00:04.000 --> 00:00:12.000', '‏قل هو الله أحد الله الصمد لم يلد ولم يولد ولم يكن له كفوا أحد', ''].join('\n');
  const QURAN_WORDS = /قل هو الله|الصمد|يولد|كفوا/;

  function published(vtt: string) {
    const s = setup();
    s.subtitles.store.delete(captionDraftKey('v1', 'ar'));
    s.media.set(captionPublishedSourceKey(JOB), vtt);
    return s;
  }
  const recording = () => {
    const seen: string[] = [];
    const t: Translator = { provider: 'workers-ai', async translate(batch, _f, _t, _c, model, usage) {
      usage.push({ model, inputUnits: 1, outputUnits: 1 });
      seen.push(...batch.items.map((i) => i.text), ...batch.context.map((i) => i.text));
      return good(batch.items);
    } };
    return { t, seen };
  };
  async function run(s: ReturnType<typeof setup>, translator: Translator, quranIndex: () => Promise<QuranIndex | null> = async () => index) {
    let m = message(payload({ source: 'published', sourceVersion: 1 }));
    for (let i = 0; i < 5; i++) {
      await processCaptionTranslateMessages([m], s.env, undefined, logger, { translator, quranIndex });
      const next = s.sent.at(-1);
      if (!next || next.message.payload.nextBatch <= (m.body.payload as CaptionTranslatePayload).nextBatch) return m;
      m = message(next.message.payload);
    }
    return m;
  }

  it('a sidecar: the Quran matcher finds the recitation, which stays a reference and never reaches the model', async () => {
    const s = published(SIDECAR);
    const { t, seen } = recording();
    await run(s, t);
    const draft = s.subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft).toMatchObject({ kind: 'translation', origin: 'translation', sourceLanguage: 'ar', sourceTrack: 'published', edited: false, machine: { provider: 'workers-ai' } });
    expect(draft.sourceVersion).toBeUndefined();
    const quran = draft.cues.flatMap((c) => c.segments).filter((x) => x.type === 'quran');
    expect(quran).toEqual([expect.objectContaining({ type: 'quran', range: expect.stringMatching(/^112:1:1-112:4:\d+$/) })]);
    expect(seen.join(' ')).not.toMatch(QURAN_WORDS);
    expect(seen.join(' ')).toContain('قال الشيخ');
    expect(JSON.stringify(draft)).not.toMatch(QURAN_WORDS);
    expect(s.calls.at(-1)).toEqual({ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'ready', minutesUsed: 0 } });
    // The sidecar is never touched: no draft is made in its language
    expect(s.subtitles.read(captionDraftKey('v1', 'ar'))).toBeNull();
    expect(s.media.read(captionSourceWorkKey(JOB))).toBeNull();
  });

  it('a track published from a draft keeps its Quran spans as references, without the matcher', async () => {
    const s = published(renderCaptionVtt(source(2)));
    const { t, seen } = recording();
    const noIndex = jest.fn(async () => null);
    await run(s, t, noIndex);
    expect(noIndex).not.toHaveBeenCalled();
    const draft = s.subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft.cues.flatMap((c) => c.segments).filter((x) => x.type === 'quran')).toEqual([
      { type: 'quran', range: '112:1:1-112:4:5', status: 'review' },
      { type: 'quran', range: '1:1:1-1:1:4', status: 'review' },
    ]);
    expect(seen.join(' ')).not.toMatch(QURAN_WORDS);
  });

  it('finishes a published track with original speech and a review flag when one cue fails', async () => {
    const s = published(renderCaptionVtt(source(2)));
    const t = scripted([(items) => good(items).map((entry) => entry.id === 'c2' ? { ...entry, text: 'Allah said ⟦Q1⟧ ⟦Q42⟧' } : entry)]);
    await run(s, t);
    const draft = s.subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!;
    expect(draft.sourceTrack).toBe('published');
    expect(draft.cues[1]).toMatchObject({
      translationNeedsReview: true,
      segments: [
        { type: 'speech', text: 'قال الله تعالى' },
        { type: 'quran', range: '112:1:1-112:4:5', status: 'review' },
      ],
    });
    expect(s.calls.at(-1)!.body).toEqual({ outcome: 'ready', minutesUsed: 0, linesNeedingReview: 1 });
  });

  it('every batch reads the same cues: the processor writes them once', async () => {
    const s = published(SIDECAR);
    const first = await readPublishedSource(s.media, payload({ source: 'published', sourceVersion: 1 }), async () => index, Date.now());
    s.media.set(captionPublishedSourceKey(JOB), 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nchanged\n');
    const again = await readPublishedSource(s.media, payload({ source: 'published', sourceVersion: 1 }), async () => null, Date.now());
    expect(again).toEqual(first);
    expect(first!.cues.some((c) => c.segments.some((x) => x.type === 'quran'))).toBe(true);
  });

  it('no fresh Quran copy: retried, never translated as speech', async () => {
    const s = published(SIDECAR);
    const { t, seen } = recording();
    const m = message(payload({ source: 'published', sourceVersion: 1 }));
    await processCaptionTranslateMessages([m], s.env, undefined, logger, { translator: t, quranIndex: async () => null });
    expect(m.retry).toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('the copy gone: source_missing', async () => {
    const s = setup();
    await processCaptionTranslateMessages([message(payload({ source: 'published', sourceVersion: 1 }))], s.env, undefined, logger, { translator: new FixtureTranslator(), quranIndex: async () => index });
    expect(s.calls.at(-1)!.body).toEqual({ outcome: 'failed', error: 'source_missing' });
  });

  it('the last attempt flags the admin with the source in the item', async () => {
    const s = published(SIDECAR);
    const broken: Translator = { provider: 'workers-ai', translate: async () => { throw new Error('capacity'); } };
    await processCaptionTranslateMessages([message(payload({ source: 'published', sourceVersion: 1 }), CAPTION_JOB_LAST_ATTEMPT)], s.env, undefined, logger, { translator: broken, quranIndex: async () => index });
    const report = JSON.parse(String((globalThis.fetch as jest.Mock).mock.calls.at(-1)[1].body));
    expect(report.events[0].action).toMatchObject({ key: `caption-job:${JOB}`, retry: { path: '/internal/captions/jobs/retry', body: { jobId: JOB } } });
    expect(JSON.stringify(report.events[0])).toContain('published');
  });
});

describe('caption answer validation', () => {
  it.each([
    ['قال النبي محمد ﷺ', 'The Prophet Muhammad, peace be upon him (ﷺ), said'],
    ['عن ابن عمر رضي الله عنه', 'It was narrated from Ibn Umar (may Allah be pleased with him)'],
  ])('accepts the required honorific expansion for %s', (text, translated) => {
    expect(text.length).toBeGreaterThanOrEqual(12);
    expect(translated.length / text.length).toBeGreaterThan(2.5);
    expect(checkTranslatedBatch([{ id: 'c1', text, quran: [] }], [{ id: 'c1', text: translated }], 'en-GB', 'ar-SA')).toMatchObject({ ok: true });
  });

  it('accounts for compact Arabic speech while keeping the original bounds for other pairs above the short-cue floor', () => {
    const items = [{ id: 'c1', text: 'فسنخبرهم بذلك في درس اليوم بإذن الله', quran: [] }];
    const answer = [{ id: 'c1', text: 'So we will surely inform all of them about that matter during today’s gathering and lesson, Allah willing.' }];
    expect(checkTranslatedBatch(items, answer, 'en', 'ar').ok).toBe(true);
    expect(checkTranslatedBatch(items, answer, 'en', 'ur')).toEqual({ ok: false, reason: 'length_ratio' });
  });

  it.each([
    ['قال النبي محمد ﷺ', 'The Prophet Muhammad, peace be upon him (ﷺ), said. This is an explanation of a hadith about kindness and why it matters.'],
    ['قال النبي محمد ﷺ', 'peace be upon him (ﷺ), peace be upon him (ﷺ), peace be upon him (ﷺ)'],
    ['قال النبي محمد ﷺ', 'peace be upon him (ﷺ)'],
    ['قال النبي محمد ﷺ', 'He, peace be upon him (ﷺ)'],
    ['قال النبي محمد', 'The Prophet Muhammad, peace be upon him (ﷺ), explained how to answer this question in detail.'],
    ['نعم', 'Yes. The answer to the question is that the speaker agrees with the previous statement.'],
    ['نعم', 'Yes, yes, yes, yes, yes'],
    ['أهلا', 'Welcome welcome welcome welcome'],
    ['سبحان الله', 'Glory to God, glory to God, glory to God'],
    ['أهلا', 'Helloooooooooooo'],
  ])('rejects runaway, repetitive, or truncated speech for %s (%#)', (text, translated) => {
    expect(checkTranslatedBatch([{ id: 'c1', text, quran: [] }], [{ id: 'c1', text: translated }], 'en', 'ar')).toEqual({ ok: false, reason: 'length_ratio' });
  });

  it('does not keep runaway repetition loops as lengthOnly review candidates', () => {
    const items = [{ id: 'c1', text: 'قال النبي محمد ﷺ', quran: [] }];
    const inspected = inspectTranslatedBatch(items, [{ id: 'c1', text: 'peace be upon him (ﷺ), peace be upon him (ﷺ), peace be upon him (ﷺ)' }], 'en', 'ar');
    expect(inspected.failures.get('c1')).toMatchObject({ reason: 'length_ratio' });
    expect(inspected.failures.get('c1')?.lengthOnly).toBeUndefined();
  });

  it.each([
    ['في بادئ الأمر في البداية', 'At first.'],
    ['فسنكفيكهم بها', 'Then we will spare you from them by means of it.'],
    ['ذكره رحمه الله', 'He mentioned it, may Allah have mercy on him.'],
    ['ذكره رحمهم الله', 'He mentioned it, may Allah have mercy upon them.'],
    ['عز وجل', 'Mighty and Majestic is He'],
    ['جل وعلا', 'Exalted and Majestic is He'],
    ['تبارك وتعالى', 'Blessed and Exalted is He'],
    ['حفظه الله', 'May Allah preserve and protect him'],
    ['رضي الله عنها', 'May Allah be pleased with her'],
    ['رضي الله عنهما', 'May Allah be pleased with both of them'],
    ['رضي الله عنهم', 'May Allah be pleased with them'],
    ['عليه السلام', 'Peace be upon him'],
    ['عليهم السلام', 'Peace be upon them'],
    ['قال ربنا سبحانه وتعالى', 'Our Lord, glorified and exalted is He, said:'],
    ['ﷺ', 'May Allah bless him and grant him peace'],
    ['قال ﷺ لهم', 'He, peace and blessings of Allah be upon him (ﷺ), told them'],
    ['علي رضي الله عنه', 'Ali (may Allah be pleased with him)'],
    ['عبد الرحمن بن عوف', 'ʿAbd al-Raḥmān ibn ʿAwf'],
    // Exact production length pattern: 10-char Arabic cue expanding to 55 chars (ratio 5.5)
    ['سبحان الله', 'Glory and praise be to Allah above every imperfection!!'],
    ['جزاكم الله', 'May Allah reward all of you with the very best goodness'],
    // Genuine dhikr repetition present in the source is preserved
    ['الله أكبر، الله أكبر، الله أكبر', 'Allah is the Greatest, Allah is the Greatest, Allah is the Greatest'],
  ])('accepts a faithful short or honorific-heavy Arabic cue (%s)', (text, translated) => {
    expect(checkTranslatedBatch([{ id: 'c1', text, quran: [] }], [translated], 'en', 'ar').ok).toBe(true);
  });

  it.each([
    ['Peace to you', 'السلام عليكم ورحمة الله وبركاته'],
    ['Thank you!', 'جزاكم الله خيراً وبارك الله فيكم'],
    ['The Prophet Muhammad, peace be upon him (ﷺ), said', 'قال النبي محمد ﷺ'],
    ['It was narrated from Ibn Umar (may Allah be pleased with him)', 'عن ابن عمر رضي الله عنه'],
    ['Yes', 'نعم، بكل تأكيد'],
  ])('accepts faithful short and honorific-heavy English→Arabic cues (%s)', (text, translated) => {
    expect(checkTranslatedBatch([{ id: 'c1', text, quran: [] }], [{ id: 'c1', text: translated }], 'ar', 'en').ok).toBe(true);
  });

  it.each([
    ['Yes', 'نعم بالتأكيد وهذا شرح طويل جداً لما قاله المتحدث في الدرس السابق وما يقصده من هذه الكلمة'],
    ['Yes', 'نعم نعم نعم نعم نعم'],
    ['It was narrated from Ibn Umar (may Allah be pleased with him)', 'رضي الله عنه'],
  ])('rejects runaway, repetitive, or truncated English→Arabic cues (%s)', (text, translated) => {
    expect(checkTranslatedBatch([{ id: 'c1', text, quran: [] }], [{ id: 'c1', text: translated }], 'ar', 'en')).toEqual({ ok: false, reason: 'length_ratio' });
  });

  it('allows short cues in other pairs while still capping runaway output on very short sources', () => {
    expect(checkTranslatedBatch([{ id: 'c1', text: 'The Prophet ﷺ', quran: [] }], [{ id: 'c1', text: 'Le Prophète, que la paix et les bénédictions soient sur lui' }], 'fr', 'en').ok).toBe(true);
    expect(checkTranslatedBatch([{ id: 'c1', text: 'Yes', quran: [] }], [{ id: 'c1', text: 'Oui, ceci est une très longue explication inventée qui dépasse largement la limite autorisée.' }], 'fr', 'en')).toEqual({ ok: false, reason: 'length_ratio' });
  });

  it('measures speech separately from Quran tokens and checks short foreign-script answers', () => {
    const quran = [
      { token: '⟦Q1⟧', segment: { type: 'quran', range: '112:1:1-112:1:4', status: 'confirmed' } },
      { token: '⟦Q2⟧', segment: { type: 'quran', range: '112:2:1-112:2:2', status: 'confirmed' } },
    ] as const;
    const items = [{ id: 'c1', text: 'ثم ⟦Q1⟧ ⟦Q2⟧', quran: [...quran] }];
    expect(checkTranslatedBatch(items, ['Then ⟦Q1⟧ ⟦Q2⟧'], 'en', 'ar').ok).toBe(true);
    expect(checkTranslatedBatch(items, ['ثم ⟦Q1⟧ ⟦Q2⟧'], 'en', 'ar')).toEqual({ ok: false, reason: 'wrong_script' });
    expect(checkTranslatedBatch(items, ['Then ⟦Q1⟧ ⟦Q1⟧ ⟦Q2⟧'], 'en', 'ar')).toEqual({ ok: false, reason: 'token_lost' });
    expect(checkTranslatedBatch(items, ['Then ⟦Q2⟧ ⟦Q1⟧'], 'en', 'ar')).toEqual({ ok: false, reason: 'token_order' });
    expect(checkTranslatedBatch(items, ['⟦Q1⟧ ⟦Q2⟧'], 'en', 'ar')).toEqual({ ok: false, reason: 'empty' });
  });

  it('applies the caption cue size limit without rejecting a long inline description', () => {
    const text = 'A line of a long description. '.repeat(40).trim();
    const items = [{ id: 'long', text, quran: [] }];
    expect(checkTranslatedBatch(items, [text], 'en').ok).toBe(true);
    expect(checkTranslatedBatch(items, [text], 'en', 'ar')).toEqual({ ok: false, reason: 'cue_limits' });
  });

  it('keeps unique explicit IDs from a wrong-sized array but never guesses their positions', () => {
    const items = ['c1', 'c2', 'c3'].map((id) => ({ id, text: 'نعم', quran: [] }));
    const answer = [{ id: 'c2', text: 'Yes' }, { id: 'c3', text: 'Yes' }, { id: 'c3', text: 'Sure' }, 'Yes'];
    expect(inspectTranslatedBatch(items, answer, 'en', 'ar')).toMatchObject({
      reason: 'length_mismatch',
      texts: new Map([['c2', 'Yes']]),
      pending: [items[0], items[2]],
    });
  });

  it('reads the complete answer after bracketed reasoning and before bracketed prose', () => {
    const expected = [{ id: 'c1', text: 'He said "[listen]"' }];
    const reply = '<think>I should preserve [notes].</think>\n' + JSON.stringify(expected) + '\n[end]';
    expect(parseJsonArray(reply)).toEqual(expected);
  });

  it('prefers an array with the expected cue IDs and preserves literal brackets and fences', () => {
    const expected = [{ id: 'c1', text: 'He wrote [notes] in ```json' }];
    const reply = '[1, 2]\n["sample"]\n' + JSON.stringify(expected) + '\n[3]';
    expect(parseJsonArray(reply, ['c1'])).toEqual(expected);
  });

  it('prefers a partial answer with an expected ID over an unrelated array of the expected size', () => {
    const expected = [{ id: 'c2', text: 'He said so' }];
    expect(parseJsonArray('[1, 2]\n' + JSON.stringify(expected), ['c1', 'c2'])).toEqual(expected);
  });

  it('rejects truncation even when one complete cue and closing brackets appear in the text', () => {
    expect(parseJsonArray('[{"id":"c1","text":"Good"},{"id":"c2","text":"Unfinished [notes]', ['c1', 'c2'])).toBeNull();
    expect(parseJsonArray('<think>[{"id":"c1","text":"An example"}]', ['c1'])).toBeNull();
  });
});

describe('translators', () => {
  it('real providers refuse to run under test (no AI spend in tests)', () => {
    expect(() => new WorkersAiTranslator({ run: jest.fn() }, {})).toThrow(/Refusing/);
    expect(() => new DeepLTranslator('key', {})).toThrow(/Refusing/);
  });

  it('disables DeepSeek reasoning, budgets JSON overhead, and retries a truncated completion', async () => {
    const { env, sent, subtitles } = setup();
    const complete = JSON.stringify([
      { id: 'c1', text: 'The sheikh said kind words today' },
      { id: 'c2', text: 'Allah the Exalted said ⟦Q1⟧' },
    ]);
    const ai = {
      run: jest.fn()
        .mockResolvedValueOnce({ choices: [{ message: { content: complete }, finish_reason: 'length' }] })
        .mockResolvedValueOnce({
          choices: [{
            message: { reasoning_content: 'Ignore [scratch work]', content: '<think>Check [notes]</think>\n' + complete + '\n[end]' },
            finish_reason: 'stop',
          }],
        }),
    };
    // The runner is entirely mocked. Exercise the provider without relaxing the real AI guard.
    const guard = jest.spyOn(reviewProvider, 'assertRealAiAllowed').mockImplementation(() => undefined);
    let t: WorkersAiTranslator;
    try {
      t = new WorkersAiTranslator(ai, {});
    } finally {
      guard.mockRestore();
    }
    await drain(env, sent, t);
    expect(ai.run).toHaveBeenCalledTimes(2);
    const [model, request] = ai.run.mock.calls[0]!;
    expect(model).toBe(DEEPSEEK_TRANSLATE_MODEL);
    expect(request).toMatchObject({ reasoning_effort: 'none', max_completion_tokens: expect.any(Number) });
    expect(request).not.toHaveProperty('max_tokens');
    const cueChars = 'قال الشيخ في درس اليوم كلامًا طيبًا'.length + 'قال الله تعالى ⟦Q1⟧'.length;
    expect(request.max_completion_tokens).toBeGreaterThan(Math.ceil(cueChars * 1.6) + 400);
    expect(ai.run.mock.calls[1]![1].messages[1].content).toContain('Output the complete JSON array');
    expect(subtitles.read<CaptionDraft>(captionDraftKey('v1', 'en'))!.cues[1]!.segments[0]).toEqual({ type: 'speech', text: 'Allah the Exalted said' });
  });

  it('fixture answers pass the quality check, long titles included (no repetition loop)', async () => {
    const items = [
      { id: 't', text: 'Tafsir of Al-Ikhlas e2e-run-7f3k2 mk9x1a2b', quran: [] },
      { id: 's', text: 'Hi', quran: [] },
      { id: 'l', text: 'The sheikh explained the meaning of sincerity in worship and how it shapes every deed of a believer', quran: [] },
    ];
    for (const to of ['ar', 'en', 'fr']) {
      const answer = await new FixtureTranslator().translate({ items, context: [] }, 'en', to, {} as never, 'fixture', []);
      expect(checkTranslatedBatch(items, answer, to)).toMatchObject({ ok: true });
    }
  });

  it('fixture mode never reaches a model; DeepL without a key is Workers AI', async () => {
    expect((await translatorFor({ TRANSLATION_PROVIDER: 'fixture' }, 'deepl')).provider).toBe('fixture');
    await expect(translatorFor({ AI: { run: jest.fn() } }, 'deepl')).rejects.toThrow(/Refusing/);
  });
});

describe('DeepL key and hosts (DEEPL-KEY; DeepL mocked)', () => {
  const MASTER = 'internal-api-key-for-tests-0123456789';
  const db = (row: unknown) => ({ prepare: () => ({ bind: () => ({ first: async () => row }) }) }) as never;

  it('the admin’s sealed key wins over the bound secret; an unreadable one falls back to it', async () => {
    const sealed = await sealServiceCredential('deepl', '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', MASTER);
    const row = { provider: 'deepl', ...sealed };
    expect(await deeplKey({ SEARCH_DB: db(row), INTERNAL_API_KEY: MASTER, AI_KEY_DEEPL: 'bound-key-000000000000' })).toBe('0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b');
    expect(await deeplKey({ SEARCH_DB: db(row), INTERNAL_API_KEY: 'rotated-internal-key-0000', AI_KEY_DEEPL: 'bound-key-000000000000' })).toBe('bound-key-000000000000');
    expect(await deeplKey({ SEARCH_DB: db(null), INTERNAL_API_KEY: MASTER })).toBeNull();
    // A key found means DeepL (whose guard refuses under test); none means Workers AI (no AI binding here)
    await expect(translatorFor({ SEARCH_DB: db(row), INTERNAL_API_KEY: MASTER }, 'deepl')).rejects.toThrow(/Refusing/);
    await expect(translatorFor({ SEARCH_DB: db(null), INTERNAL_API_KEY: MASTER }, 'deepl')).rejects.toThrow(/AI binding missing/);
  });

  it('Free keys (":fx") call api-free.deepl.com, Pro keys api.deepl.com; 403 and 456 are DeeplErrors', async () => {
    const saved = { NODE_ENV: process.env.NODE_ENV, CI: process.env.CI, E2E_ENV: process.env.E2E_ENV };
    // The guard reads process.env: lift it for this test only; every call goes to the mock below
    process.env.NODE_ENV = 'development';
    delete process.env.CI;
    delete process.env.E2E_ENV;
    try {
      const seen: string[] = [];
      const answer = (status: number) =>
        (async (url: RequestInfo) => {
          seen.push(String(url));
          return new Response(JSON.stringify({ translations: [{ text: 'Hello' }] }), { status });
        }) as typeof fetch;
      const batch = { items: [{ id: 'a', text: 'مرحبا', quran: [] }], context: [] } as never;
      const usage: never[] = [];
      await new DeepLTranslator('0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b:fx', {}, answer(200)).translate(batch, 'ar', 'en', {}, 'deepl-pro', usage);
      await new DeepLTranslator('0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', {}, answer(200)).translate(batch, 'ar', 'en', {}, 'deepl-pro', usage);
      expect(seen).toEqual(['https://api-free.deepl.com/v2/translate', 'https://api.deepl.com/v2/translate']);
      await expect(new DeepLTranslator('k:fx', {}, answer(403)).translate(batch, 'ar', 'en', {}, 'deepl-pro', usage)).rejects.toMatchObject({ code: 'invalid', status: 403 });
      await expect(new DeepLTranslator('k:fx', {}, answer(456)).translate(batch, 'ar', 'en', {}, 'deepl-pro', usage)).rejects.toMatchObject({ code: 'quota', status: 456 });
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
});

describe('a translation whose message or worker was lost (#2737)', () => {
  const lostPayload = (over: Partial<CaptionTranslatePayload> = {}) => payload({ run: 1, ...over });

  it('a newer run at work: the older message stops, gives its budget back and leaves the files alone', async () => {
    for (const [error, left] of [['job_superseded', true], ['job_not_active', false]] as const) {
      (settleBudget as jest.Mock).mockClear();
      const t = setup();
      const key = captionTranslateWorkKey(JOB);
      t.env.REVIEW_MEDIA.set(key, JSON.stringify({ jobId: JOB, batchesDone: 0, texts: {}, provider: 'workers-ai', model: 'm' }));
      const bodies: unknown[] = [];
      t.env.VIDEOS.fetch = async (_url: RequestInfo, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), new Response(JSON.stringify({ success: false, error }), { status: 409 }));
      const translate = jest.fn();
      const m = message(lostPayload());
      await processCaptionTranslateMessages([m], t.env as never, undefined, logger, { translator: { provider: 'fake', translate } as never });
      expect(m.ack).toHaveBeenCalled();
      expect(bodies).toEqual([{ status: 'translating', done: 0, total: 1, run: 1 }]);
      expect([translate.mock.calls.length, t.sent.length, t.env.REVIEW_MEDIA.store.has(key)]).toEqual([0, 0, left]);
      expect((settleBudget as jest.Mock).mock.calls.map((c) => c[2])).toEqual([0]);
    }
  });

  it('waiting for its turn, it says so every few hours, and keeps which run it is', async () => {
    const t = setup();
    const turn = jest.spyOn(budgetOrder, 'captionBudgetTurn').mockResolvedValue({ turn: false, origin: 'import', limited: true } as never);
    try {
      let p = lostPayload();
      const said: number[] = [];
      const start = Date.parse('2026-12-23T00:00:00.000Z');
      for (let hour = 0; hour <= 12; hour++) {
        const before = t.calls.length;
        await processCaptionTranslateMessages([message(p)], t.env as never, undefined, logger, { now: () => start + hour * 3_600_000 });
        if (t.calls.length > before) said.push(hour);
        p = t.sent.at(-1)!.message.payload;
      }
      expect(said).toEqual([0, 6, 12]);
      expect(p.run).toBe(1);
    } finally {
      turn.mockRestore();
    }
  });
});
