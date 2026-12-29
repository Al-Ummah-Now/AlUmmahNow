/**
 * On-demand transcription in the processor (AUN-CAPTIONS §5.1): one chunk per delivery, the
 * partial transcript resumed and never forked, the budget wait, phantom phrases dropped, Quran
 * written as references, and api-videos told of progress, the end and a cancel. Fake speech
 * only: no AI, no QF.
 */
jest.mock('../moderation/budget', () => ({ isBudgetSpent: jest.fn(async () => false), reserveBudget: jest.fn(async () => true), settleBudget: jest.fn(async () => undefined) }));
jest.mock('../moderation/usage', () => ({ recordUsage: jest.fn(async () => 10) }));

import { CAPTION_TURN_REPORT_MS, MessageType, QuranIndex, captionWorkTranscriptKey, captionDraftKey, captionVersionKey, kidsCheckJobModel, kidsTranscriptKey, type CaptionDraft, type CaptionJobPayload, type KidsTranscriptFile } from '@al-ummah/shared-types';
import { reserveBudget, settleBudget } from '../moderation/budget';
import { recordUsage } from '../moderation/usage';
import {
  BUDGET_RESET_SPREAD_SECONDS,
  CAPTION_JOB_LAST_ATTEMPT,
  MAX_QUEUE_DELAY_SECONDS,
  budgetWaitSeconds,
  WhisperCaptionAsr,
  collapseLoops,
  filterTranscript,
  isCaptionJobPayload,
  processCaptionJobMessages,
  type CaptionAsr,
} from '../captions/job';
import * as budgetOrder from '../captions/budget-order';
import { resumeWaitingCaptionJobs } from '../captions/budget-resume';
import { miniQuranRows } from './fixtures/quran-mini';

const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), job: jest.fn() } as never;
const JOB = 'job-0000-1111';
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

function setup(chunks = 2, videosStatus: (path: string) => number = () => 200) {
  const REVIEW_MEDIA = new Bucket();
  REVIEW_MEDIA.set(
    `captions-work/${JOB}/manifest.json`,
    JSON.stringify({ jobId: JOB, videoId: 'v1', durationMs: chunks * 600_000 - 30_000, audio: Array.from({ length: chunks }, (_, i) => ({ key: `captions-work/${JOB}/a${i}.mp3`, startMs: i * 600_000, endMs: (i + 1) * 600_000 })) }),
  );
  for (let i = 0; i < chunks; i++) REVIEW_MEDIA.set(`captions-work/${JOB}/a${i}.mp3`, `audio-${i}`);
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const costs: Array<{ path: string; body: Record<string, unknown> }> = [];
  const sent: Array<{ message: { type: number; payload: CaptionJobPayload }; options?: { delaySeconds?: number } }> = [];
  const env = {
    REPORTS_DB: {} as never,
    REVIEW_MEDIA,
    subtitles: new Bucket(),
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
  return { env, calls, costs, sent, REVIEW_MEDIA, subtitles: env.subtitles };
}

const payload = (over: Partial<CaptionJobPayload> = {}): CaptionJobPayload => ({
  jobId: JOB,
  videoId: 'v1',
  language: 'ar',
  replace: false,
  requestedBy: 'owner',
  audioManifestKey: `captions-work/${JOB}/manifest.json`,
  nextChunk: 0,
  prompt: 'A talk',
  model: '@cf/openai/whisper-large-v3-turbo',
  dailyBudgetUsd: 1,
  requestedAt: '2026-11-14T00:00:00.000Z',
  ...over,
});
const message = (p: unknown = payload(), attempts = 1) => ({ body: { id: 'm', type: MessageType.CaptionJob, payload: p }, attempts, ack: jest.fn(), retry: jest.fn() });

const speech = (byChunk: (startMs: number) => Array<{ offset: number; text: string }>): CaptionAsr & { prompts: Array<string | undefined> } => {
  const prompts: Array<string | undefined> = [];
  return {
    provider: 'fake',
    prompts,
    async transcribe(audio, _language, prompt, usage) {
      prompts.push(prompt);
      usage.push({ model: '@cf/openai/whisper-large-v3-turbo', inputUnits: 600, outputUnits: 0 });
      return { segments: byChunk(audio.startMs).map((s, i) => ({ startMs: audio.startMs + s.offset, endMs: audio.startMs + s.offset + 4000 + i, text: s.text })) };
    },
  };
};
const deps = (asr: CaptionAsr) => ({ asr, quranIndex: async () => index });
/** SEARCH_DB stand-in for a wake: one person's waiting job and its count; the live budget rows are unreadable (the payload's apply) */
const woken = (jobId: string) => ({
  prepare: (sql: string) => ({
    first: async () => (sql.includes("COUNT(*) AS n FROM caption_jobs WHERE status = 'waiting_budget'") ? { n: 1 } : null),
    bind: () => ({
      all: async () => (sql.includes('FROM caption_jobs') ? { results: [{ id: jobId, origin: 'person' }] } : { results: [] }),
      first: async () => null,
    }),
  }),
});

beforeEach(() => {
  (reserveBudget as jest.Mock).mockResolvedValue(true);
  globalThis.fetch = jest.fn(async () => new Response('{}')) as never;
});

describe('caption job consumer', () => {
  it('transcribes one chunk per delivery, then writes the draft with Quran as references and finishes', async () => {
    const { env, calls, sent, subtitles } = setup(2);
    const asr = speech((at) => (at === 0 ? [{ offset: 0, text: 'قال الشيخ في درس اليوم' }, { offset: 4000, text: RECITED }] : [{ offset: 0, text: 'Thank you.' }, { offset: 5000, text: 'وهذه السورة تعدل ثلث القرآن' }]));

    let m = message();
    await processCaptionJobMessages([m], env, undefined, logger, deps(asr));
    expect(m.ack).toHaveBeenCalled();
    expect(sent.map((s) => s.message.payload.nextChunk)).toEqual([1]);
    expect(calls).toEqual([{ path: `/internal/captions/jobs/${JOB}/progress`, body: { status: 'transcribing', done: 0, total: 2 } }]);
    expect(recordUsage).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ feature: 'captions', inputTokens: 600 }), expect.any(Number));

    m = message(sent[0]!.message.payload);
    await processCaptionJobMessages([m], env, undefined, logger, deps(asr));
    expect(sent.map((s) => s.message.payload.nextChunk)).toEqual([1, 2]);

    m = message(sent[1]!.message.payload);
    await processCaptionJobMessages([m], env, undefined, logger, deps(asr));
    expect(asr.prompts).toEqual(['A talk', 'A talk']);
    const draft = subtitles.read<CaptionDraft>(captionDraftKey('v1', 'ar'))!;
    expect(draft.origin).toBe('transcription');
    expect(draft.machine).toEqual({ provider: 'fake', model: '@cf/openai/whisper-large-v3-turbo', jobId: JOB });
    const all = JSON.stringify(draft.cues);
    expect(all).not.toContain('Thank you');
    // Recitation is a reference to the official text, never shown ASR text (`heard` is never rendered)
    const speechText = draft.cues.flatMap((c) => c.segments.filter((s) => s.type === 'speech').map((s) => (s as { text: string }).text)).join(' ');
    expect(speechText).not.toContain('الصمد');
    expect(draft.cues.flatMap((c) => c.segments).find((s) => s.type === 'quran')).toMatchObject({ range: '112:1:1-112:4:5', status: 'confirmed' });
    expect(calls.slice(-2)).toEqual([
      { path: `/internal/captions/jobs/${JOB}/progress`, body: { status: 'postprocessing', done: 2, total: 2 } },
      { path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'ready', minutesUsed: 20 } },
    ]);
  });

  it('a run with a version writes that version only, once: a creator\'s changes stay when the message comes again', async () => {
    const { env, calls, subtitles } = setup(1);
    const versionId = 'cv_01KCJ00000000000000000000A';
    const older = JSON.stringify({ version: 4, cues: [], updatedBy: 'owner' });
    subtitles.set(captionDraftKey('v1', 'ar'), older);
    const asr = speech(() => [{ offset: 0, text: RECITED }]);
    await processCaptionJobMessages([message(payload({ versionId }))], env, undefined, logger, deps(asr));
    const last = payload({ versionId, nextChunk: 1 });
    await processCaptionJobMessages([message(last)], env, undefined, logger, deps(asr));
    const key = captionVersionKey('v1', 'ar', versionId);
    expect(subtitles.read(key)).toMatchObject({ versionId, version: 1, origin: 'transcription', machine: { jobId: JOB }, cues: [{ segments: [{ type: 'quran', range: '112:1:1-112:4:5' }] }] });
    expect(subtitles.store.get(captionDraftKey('v1', 'ar'))!.value).toBe(older);
    expect(calls.at(-1)).toMatchObject({ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'ready' } });

    subtitles.set(key, JSON.stringify({ versionId, version: 2, cues: [], edited: true }));
    env.REVIEW_MEDIA = setup(1).REVIEW_MEDIA;
    await processCaptionJobMessages([message(payload({ versionId }))], env, undefined, logger, deps(asr));
    await processCaptionJobMessages([message(last)], env, undefined, logger, deps(asr));
    expect(subtitles.read(key)).toMatchObject({ version: 2, edited: true });
    expect(isCaptionJobPayload(payload({ versionId: '../other' }))).toBe(false);
  });

  it('reports each step\'s real spend to api-videos after settling the budget, and never fails the job when that report fails', async () => {
    const ok = setup(1);
    const asr = speech(() => [{ offset: 0, text: 'كلام' }]);
    await processCaptionJobMessages([message()], ok.env, undefined, logger, deps(asr));
    // recordUsage answers 10 neurons: 10 * $0.011 / 1000
    expect(ok.costs).toEqual([{ path: `/internal/captions/jobs/${JOB}/cost`, body: { costUsd: expect.closeTo(0.00011, 10) } }]);

    const failing = setup(1, (path) => (path.endsWith('/cost') ? 500 : 200));
    const m = message();
    await processCaptionJobMessages([m], failing.env, undefined, logger, deps(asr));
    expect(m.ack).toHaveBeenCalled();
    expect(m.retry).not.toHaveBeenCalled();
    expect(failing.sent.map((s) => s.message.payload.nextChunk)).toEqual([1]);
  });

  it('an automatic or imported job reserves only up to the cap less the people’s share; a person’s job up to the whole cap', async () => {
    const asr = speech(() => [{ offset: 0, text: 'كلام' }]);
    const capOf = async (over: Partial<CaptionJobPayload>) => {
      (reserveBudget as jest.Mock).mockClear();
      await processCaptionJobMessages([message(payload(over))], setup(1).env, undefined, logger, deps(asr));
      return (reserveBudget as jest.Mock).mock.calls[0]![1] as number;
    };
    const person = await capOf({ origin: 'person' });
    expect(await capOf({ origin: 'import', requestedBy: 'usr_admin' })).toBeCloseTo(person * 0.8, 6);
    // An older message without an origin: the automatic requester is bulk, anyone else a person
    expect(await capOf({ requestedBy: 'system:auto-captions' })).toBeCloseTo(person * 0.8, 6);
    expect(await capOf({})).toBe(person);
  });

  describe('a message or worker that was lost (#2737)', () => {
    const talk = () => speech(() => [{ offset: 0, text: 'قال الشيخ في درس اليوم' }]);
    const partial = (t: ReturnType<typeof setup>, chunksDone: number) =>
      t.REVIEW_MEDIA.set(captionWorkTranscriptKey(JOB), JSON.stringify({ jobId: JOB, chunksDone, segments: Array.from({ length: chunksDone }, (_, i) => ({ startMs: i * 600_000, endMs: i * 600_000 + 4000, text: 'قال الشيخ في درس اليوم' })) }));

    it('a worker that kept its chunk but could not send the job on: the retry goes on from there', async () => {
      const t = setup(3);
      const asr = talk();
      const broken = { ...t.env, MESSAGE_QUEUE: { send: async () => { throw new Error('queue down'); } } };
      const first = message(payload({ run: 1 }));
      await processCaptionJobMessages([first], broken as never, undefined, logger, deps(asr));
      expect(first.retry).toHaveBeenCalled();
      await processCaptionJobMessages([message(payload({ run: 1 }), 2)], t.env, undefined, logger, deps(asr));
      expect(t.sent.map((s) => s.message.payload.nextChunk)).toEqual([2]);
      expect(asr.prompts).toHaveLength(2);
      expect(t.REVIEW_MEDIA.read<{ chunksDone: number }>(captionWorkTranscriptKey(JOB))!.chunksDone).toBe(2);
    });

    it('a duplicate of a delivery that moved the job on is still dropped', async () => {
      const t = setup(3);
      partial(t, 1);
      await processCaptionJobMessages([message()], t.env, undefined, logger, deps(talk()));
      expect([t.sent, t.calls]).toEqual([[], []]);
    });

    it('sent again, the job goes on where its transcript is, also through a wait for the budget', async () => {
      const t = setup(3);
      partial(t, 2);
      const asr = talk();
      (reserveBudget as jest.Mock).mockResolvedValueOnce(false);
      await processCaptionJobMessages([message(payload({ run: 2, resume: true }))], t.env, undefined, logger, deps(asr));
      const slept = t.sent[0]!.message.payload;
      expect([slept.nextChunk, slept.resume, slept.run]).toEqual([2, undefined, 2]);
      await processCaptionJobMessages([message(slept)], t.env, undefined, logger, deps(asr));
      expect(asr.prompts).toHaveLength(1);
      expect(t.sent[1]!.message.payload).toMatchObject({ nextChunk: 3, run: 2 });
      expect(t.calls.map(({ body }) => [body.status, body.done, body.run])).toEqual([['waiting_budget', 2, 2], ['transcribing', 2, 2]]);
    });

    it('a newer run at work: the older message stops, spends nothing and leaves the files alone', async () => {
      for (const [error, left] of [['job_superseded', true], ['job_not_active', false]] as const) {
        (settleBudget as jest.Mock).mockClear();
        const t = setup(2);
        partial(t, 1);
        t.env.VIDEOS.fetch = async () => new Response(JSON.stringify({ success: false, error }), { status: 409 });
        const asr = talk();
        const m = message(payload({ nextChunk: 1, run: 1 }));
        await processCaptionJobMessages([m], t.env, undefined, logger, deps(asr));
        expect(m.ack).toHaveBeenCalled();
        expect([asr.prompts.length, t.sent.length, t.REVIEW_MEDIA.store.has(captionWorkTranscriptKey(JOB))]).toEqual([0, 0, left]);
        const [reserved, settled] = [(reserveBudget as jest.Mock).mock.calls.at(-1)!, (settleBudget as jest.Mock).mock.calls];
        expect(settled.map((c) => [c[1], c[2]])).toEqual([[reserved[2], 0]]);
      }
    });

    it('waiting for its turn, it says so every few hours', async () => {
      const t = setup(1);
      jest.spyOn(budgetOrder, 'captionBudgetTurn').mockResolvedValue({ turn: false, origin: 'auto', limited: true } as never);
      try {
        let p = payload({ origin: 'auto', run: 1 });
        const start = Date.parse('2026-12-23T00:00:00.000Z');
        const said: number[] = [];
        for (let at = 0; at <= 2 * CAPTION_TURN_REPORT_MS; at += CAPTION_TURN_REPORT_MS / 6) {
          const before = t.calls.length;
          await processCaptionJobMessages([message(p)], t.env, undefined, logger, { ...deps(talk()), now: () => start + at });
          if (t.calls.length > before) said.push(at / CAPTION_TURN_REPORT_MS);
          p = t.sent.at(-1)!.message.payload;
        }
        expect(said).toEqual([0, 1, 2]);
        // A message from before the time was kept says so at once
        const before = t.calls.length;
        await processCaptionJobMessages([message(payload({ origin: 'auto', budgetTurnWait: true }))], t.env, undefined, logger, deps(talk()));
        expect(t.calls.length).toBe(before + 1);
      } finally {
        jest.restoreAllMocks();
      }
    });

    it('its draft was written but the end was not told: it is ready, and what the creator changed since stays', async () => {
      for (const replace of [false, true]) {
        const t = setup(1);
        partial(t, 1);
        const answers = [200, 500];
        const fetch = t.env.VIDEOS.fetch;
        t.env.VIDEOS.fetch = async (url, init) => { await fetch(url, init); return new Response('{}', { status: answers.shift() ?? 200 }); };
        const p = payload({ nextChunk: 1, replace });
        const first = message(p);
        await processCaptionJobMessages([first], t.env, undefined, logger, deps(talk()));
        expect(first.retry).toHaveBeenCalled();
        const key = captionDraftKey('v1', 'ar');
        const mine = JSON.stringify({ ...t.subtitles.read<CaptionDraft>(key)!, version: 5, edited: true });
        t.subtitles.set(key, mine);
        await processCaptionJobMessages([message(p, 2)], t.env, undefined, logger, deps(talk()));
        expect(t.subtitles.store.get(key)!.value).toBe(mine);
        expect(t.calls.at(-1)!.body).toEqual({ outcome: 'ready', minutesUsed: 10 });
      }
    });
  });

  describe('a transcript for the kids check', () => {
    const forKids = (over: Partial<CaptionJobPayload> = {}) => payload({ origin: 'kids_check', requestedBy: 'system:kids-check', kidsMedia: 'edit-1', model: kidsCheckJobModel(payload().model), prompt: undefined, ...over });
    /** Every delivery of the job, one after the other. */
    const run = async (t: ReturnType<typeof setup>, asr: CaptionAsr, p = forKids()) => {
      let next: CaptionJobPayload | undefined = p;
      for (let i = 0; next && i < 5; i++) {
        const m = message(next);
        const before = t.sent.length;
        await processCaptionJobMessages([m], t.env, undefined, logger, deps(asr));
        expect(m.ack).toHaveBeenCalled();
        next = t.sent[before]?.message.payload;
      }
    };

    it('goes to its own file, with Quran as references; the creator’s draft is neither read nor written', async () => {
      const t = setup(1);
      t.subtitles.set(captionDraftKey('v1', 'ar'), '{"mine":true}');
      await run(t, speech(() => [{ offset: 0, text: 'قال الشيخ في درس اليوم' }, { offset: 4000, text: RECITED }]));
      const file = t.subtitles.read<KidsTranscriptFile>(kidsTranscriptKey('v1', 'edit-1'))!;
      expect(file).toMatchObject({ v: 1, videoId: 'v1', jobId: JOB, media: 'edit-1', language: 'ar' });
      expect(file.cues.flatMap((c) => c.segments.map((s) => s.type))).toEqual(expect.arrayContaining(['speech', 'quran']));
      expect([...t.subtitles.store.keys()].sort()).toEqual([captionDraftKey('v1', 'ar'), kidsTranscriptKey('v1', 'edit-1')].sort());
      expect(t.subtitles.store.get(captionDraftKey('v1', 'ar'))!.value).toBe('{"mine":true}');
      expect(t.calls.at(-1)).toEqual({ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'ready', minutesUsed: 10 } });
    });

    it('nothing said, or only what Whisper invents over music: ready, with no words', async () => {
      for (const lines of [[], [{ offset: 0, text: 'Thanks for watching' }]]) {
        const t = setup(1);
        await run(t, speech(() => lines));
        expect(t.subtitles.read<KidsTranscriptFile>(kidsTranscriptKey('v1', 'edit-1'))!.cues).toEqual([]);
        expect(t.calls.at(-1)!.body).toEqual({ outcome: 'ready', minutesUsed: 10 });
      }
      // The same for a creator's job is still "no speech"
      const theirs = setup(1);
      await run(theirs, speech(() => []), payload());
      expect(theirs.calls.at(-1)!.body).toEqual({ outcome: 'failed', error: 'no_speech' });
    });

    it('half of such a message is refused: a rolled-back api-videos built it, and it would become the creator’s draft', async () => {
      // As that one builds it from the row: the row's model and `auto`, without a word of the kids check
      const built = payload({ origin: 'auto', requestedBy: 'system:kids-check', model: kidsCheckJobModel(payload().model), detectLanguage: true });
      const t = setup(1);
      await run(t, speech(() => [{ offset: 0, text: 'قال الشيخ في درس اليوم' }]), built);
      expect([t.subtitles.store.size, t.sent]).toEqual([0, []]);
      expect(t.calls).toEqual([{ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'failed', error: 'transcription_failed', ...(built.run === undefined ? {} : { run: built.run }) } }]);
      expect(isCaptionJobPayload(forKids())).toBe(true);
      expect(isCaptionJobPayload(payload())).toBe(true);
      for (const over of [{ model: payload().model }, { kidsMedia: undefined }, { origin: 'auto' as const }]) expect(isCaptionJobPayload(forKids(over))).toBe(false);
    });

    it('keeps its marks in every message that follows, and runs the plain model', async () => {
      const t = setup(2);
      const models: string[] = [];
      const asr = speech(() => [{ offset: 0, text: 'كلام' }]);
      const p = forKids();
      await processCaptionJobMessages([message(p)], t.env, undefined, logger, deps(asr));
      expect(t.sent[0]!.message.payload).toMatchObject({ origin: 'kids_check', kidsMedia: 'edit-1', model: p.model });
      const AI = { run: jest.fn(async (model: string) => (models.push(model), { segments: [], transcription_info: { language: 'ar' } })) };
      // `AI` is a fake here: only the guard against a real one in tests has to let it through
      const processEnv = jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'production', CI: '' });
      try {
        await processCaptionJobMessages([message(p)], { ...setup(1).env, AI } as never, undefined, logger, { ...deps(asr), asr: undefined });
      } finally {
        processEnv.restore();
      }
      expect(models).toEqual([payload().model]);
    });

    it('says each time that it still waits its turn', async () => {
      const t = setup(1);
      jest.spyOn(budgetOrder, 'captionBudgetTurn').mockResolvedValue({ turn: false, origin: 'kids_check', limited: true } as never);
      try {
        for (const p of [forKids(), forKids({ budgetTurnWait: true })]) await processCaptionJobMessages([message(p)], t.env, undefined, logger, deps(speech(() => [])));
        expect(t.calls.map(({ body }) => body.status)).toEqual(['waiting_budget', 'waiting_budget']);
      } finally {
        jest.restoreAllMocks();
      }
    });

    it('a late message of one that is ready finds no audio, and that is no failure', async () => {
      const posted: any[] = [];
      globalThis.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => (posted.push(JSON.parse(String(init?.body))), new Response('{}'))) as never;
      const t = setup(1);
      t.REVIEW_MEDIA.store.clear();
      t.env.VIDEOS.fetch = async () => new Response(JSON.stringify({ success: true, result: { status: 'ready' } }));
      await processCaptionJobMessages([message(forKids())], t.env, undefined, logger, deps(speech(() => [])));
      await new Promise((r) => setTimeout(r, 0));
      expect(posted).toEqual([]);
    });

    it('is held to the automatic jobs’ share of the budget', async () => {
      const capOf = async (p: CaptionJobPayload) => {
        (reserveBudget as jest.Mock).mockClear();
        await processCaptionJobMessages([message(p)], setup(1).env, undefined, logger, deps(speech(() => [])));
        return (reserveBudget as jest.Mock).mock.calls[0]![1] as number;
      };
      expect(await capOf(forKids())).toBeCloseTo((await capOf(payload({ origin: 'person' }))) * 0.8, 6);
    });

    it('that gives up, or whose audio is gone, is on the Errors page by its own name', async () => {
      const posted: any[] = [];
      globalThis.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => (posted.push(JSON.parse(String(init?.body))), new Response('{}'))) as never;
      const broken: CaptionAsr = { provider: 'fake', transcribe: async () => { throw new Error('model down'); } };
      await processCaptionJobMessages([message(forKids(), CAPTION_JOB_LAST_ATTEMPT)], setup(1).env, undefined, logger, deps(broken));
      const gone = setup(1);
      gone.REVIEW_MEDIA.store.clear();
      await processCaptionJobMessages([message(forKids())], gone.env, undefined, logger, deps(broken));
      await new Promise((r) => setTimeout(r, 0));
      const actions = posted.flatMap((b) => b.events ?? []).map((e: any) => e.action).filter(Boolean);
      expect(actions.map((a: any) => [a.key, a.title])).toEqual(Array(2).fill([`caption-job:${JOB}`, 'Transcript for the kids check failed']));
      expect(gone.calls.at(-1)!.body).toEqual({ outcome: 'failed', error: 'audio_unavailable' });
    });
  });

  it('a duplicate delivery never forks the job', async () => {
    const { env, sent } = setup(2);
    const asr = speech(() => [{ offset: 0, text: 'كلام' }]);
    await processCaptionJobMessages([message()], env, undefined, logger, deps(asr));
    const dup = message();
    await processCaptionJobMessages([dup], env, undefined, logger, deps(asr));
    expect(dup.ack).toHaveBeenCalled();
    expect(sent).toHaveLength(1);
  });

  it('waits quietly for the budget reset when the budget is spent: no admin report per attempt (prod 2026-12-01: 6,039 in 11 h)', async () => {
    const { env, sent, calls } = setup(1);
    (reserveBudget as jest.Mock).mockResolvedValue(false);
    const m = message();
    const asr = speech(() => [{ offset: 0, text: 'قال الشيخ في درس اليوم' }]);
    const now = Date.UTC(2026, 11, 1, 20, 0, 0);
    await processCaptionJobMessages([m], env, undefined, logger, { ...deps(asr), now: () => now });
    expect(m.ack).toHaveBeenCalled();
    // 4 h to 00:00 UTC, then a minute and part of the spread: never the old hourly re-ask
    const delay = sent[0]!.options!.delaySeconds!;
    expect(delay).toBeGreaterThanOrEqual(4 * 3600 + 60);
    expect(delay).toBeLessThan(4 * 3600 + 60 + BUDGET_RESET_SPREAD_SECONDS);
    expect(sent[0]!.message.payload.nextChunk).toBe(0);
    expect(calls[0]!.body).toEqual({ status: 'waiting_budget', done: 0, total: 1 });
    expect(asr.prompts).toHaveLength(0);

    (reserveBudget as jest.Mock).mockResolvedValue(true);
    const afterReset = () => now + delay * 1000;
    const resumed = message(sent[0]!.message.payload);
    await processCaptionJobMessages([resumed], env, undefined, logger, { ...deps(asr), now: afterReset });
    expect(resumed.ack).toHaveBeenCalled();
    expect(calls.map(({ body }) => body.status)).toEqual(['waiting_budget', 'transcribing']);
    const finish = message(sent[1]!.message.payload);
    await processCaptionJobMessages([finish], env, undefined, logger, { ...deps(asr), now: afterReset });
    expect(finish.ack).toHaveBeenCalled();
    expect(calls.at(-1)?.body).toMatchObject({ outcome: 'ready' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('a job asleep until the reset records its next message; once a larger budget woke it, the old delayed message is a no-op (no budget, no progress)', async () => {
    const { env, sent, calls, REVIEW_MEDIA } = setup(1);
    (reserveBudget as jest.Mock).mockResolvedValue(false);
    const asr = speech(() => [{ offset: 0, text: 'كلام' }]);
    await processCaptionJobMessages([message()], env, undefined, logger, deps(asr));
    const delayed = sent[0]!.message.payload;
    expect(delayed.sleep).toEqual(expect.any(String));
    const waiting = REVIEW_MEDIA.read<{ sleep: string; payload: CaptionJobPayload }>(`captions-work/${JOB}/waiting.json`)!;
    expect(waiting.sleep).toBe(delayed.sleep);
    expect(waiting.payload.sleep).toBeUndefined();

    // An admin raised the budget: the wake claims the sleep and sends the job on (budget-resume.ts)
    (reserveBudget as jest.Mock).mockResolvedValue(true);
    const outcome = await resumeWaitingCaptionJobs({ ...env, SEARCH_DB: woken(JOB) as never, MESSAGE_QUEUE: env.MESSAGE_QUEUE } as never, logger, Date.UTC(2026, 11, 20, 15));
    expect(outcome).toEqual({ woken: 1, waiting: 1, more: false });
    expect(sent.at(-1)!.message.payload).toMatchObject({ jobId: JOB, nextChunk: 0 });
    expect(sent.at(-1)!.message.payload.sleep).toBeUndefined();

    // The old delayed message comes back at the reset: it does nothing at all
    (reserveBudget as jest.Mock).mockClear();
    const before = { calls: calls.length, sent: sent.length };
    const old = message(delayed);
    await processCaptionJobMessages([old], env, undefined, logger, deps(asr));
    expect(old.ack).toHaveBeenCalled();
    expect(reserveBudget).not.toHaveBeenCalled();
    expect(calls.length).toBe(before.calls);
    expect(sent.length).toBe(before.sent);
    expect(asr.prompts).toHaveLength(0);
  });

  it('a budget wait lasts until the UTC reset, spread over the hour after it, and at most the queue\'s 12 h', () => {
    const at = (h: number, m = 0) => Date.UTC(2026, 11, 1, h, m, 0);
    expect(budgetWaitSeconds(at(20), () => 0)).toBe(4 * 3600 + 60);
    expect(budgetWaitSeconds(at(20), () => 0.999)).toBe(4 * 3600 + 60 + Math.floor(0.999 * BUDGET_RESET_SPREAD_SECONDS));
    expect(budgetWaitSeconds(at(23, 59), () => 0)).toBe(120);
    // 02:45, when production ran out: 12 h, then one more wait reaches the reset (two asks a day, not 21)
    expect(budgetWaitSeconds(at(2, 45), () => 0.5)).toBe(MAX_QUEUE_DELAY_SECONDS);
    expect(budgetWaitSeconds(at(14, 45), () => 0)).toBe(9 * 3600 + 15 * 60 + 60);
  });

  it('stops quietly once api-videos says the job was cancelled or erased, deleting its work', async () => {
    const { env, sent, REVIEW_MEDIA } = setup(1, () => 409);
    const asr = speech(() => [{ offset: 0, text: 'كلام' }]);
    const m = message();
    await processCaptionJobMessages([m], env, undefined, logger, deps(asr));
    expect(m.ack).toHaveBeenCalled();
    expect(m.retry).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect(asr.prompts).toHaveLength(0);
    expect([...REVIEW_MEDIA.store.keys()].filter((k) => k.startsWith(`captions-work/${JOB}/`))).toEqual([]);
  });

  it('only silence or phantom phrases → no_speech; a draft written meanwhile → draft_exists', async () => {
    const one = setup(1);
    const silent = speech(() => [{ offset: 0, text: 'Thanks for watching!' }]);
    await processCaptionJobMessages([message()], one.env, undefined, logger, deps(silent));
    await processCaptionJobMessages([message(payload({ nextChunk: 1 }))], one.env, undefined, logger, deps(silent));
    expect(one.calls.at(-1)).toEqual({ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'failed', error: 'no_speech' } });

    const two = setup(1);
    two.subtitles.set(captionDraftKey('v1', 'ar'), '{"version":3}');
    const talk = speech(() => [{ offset: 0, text: 'كلام' }]);
    await processCaptionJobMessages([message()], two.env, undefined, logger, deps(talk));
    await processCaptionJobMessages([message(payload({ nextChunk: 1 }))], two.env, undefined, logger, deps(talk));
    expect(two.calls.at(-1)!.body).toEqual({ outcome: 'failed', error: 'draft_exists' });
  });

  it('retries a failing step, then fails the job and flags the admin with a free Retry', async () => {
    const { env, calls } = setup(1);
    const broken: CaptionAsr = { provider: 'fake', transcribe: async () => { throw new Error('capacity'); } };
    const early = message(payload(), 1);
    await processCaptionJobMessages([early], env, undefined, logger, deps(broken));
    expect(early.retry).toHaveBeenCalledWith({ delaySeconds: 60 });

    const last = message(payload(), CAPTION_JOB_LAST_ATTEMPT);
    await processCaptionJobMessages([last], env, undefined, logger, deps(broken));
    expect(last.ack).toHaveBeenCalled();
    expect(calls.at(-1)).toEqual({ path: `/internal/captions/jobs/${JOB}/finish`, body: { outcome: 'failed', error: 'transcription_failed' } });
    const report = JSON.parse(String((globalThis.fetch as jest.Mock).mock.calls.at(-1)[1].body));
    expect(report.events[0].action).toMatchObject({ key: `caption-job:${JOB}`, retry: { kind: 'service', service: 'api-videos', path: '/internal/captions/jobs/retry', body: { jobId: JOB } } });
  });

  it('waits for a fresh Quran copy rather than draft recitation as ASR text', async () => {
    const { env, subtitles } = setup(1);
    const asr = speech(() => [{ offset: 0, text: RECITED }]);
    await processCaptionJobMessages([message()], env, undefined, logger, deps(asr));
    const m = message(payload({ nextChunk: 1 }));
    await processCaptionJobMessages([m], env, undefined, logger, { asr, quranIndex: async () => null });
    expect(m.retry).toHaveBeenCalled();
    expect(subtitles.read(captionDraftKey('v1', 'ar'))).toBeNull();
  });

  it('accepts only this video’s review audio or the job’s own extraction', () => {
    expect(isCaptionJobPayload(payload())).toBe(true);
    expect(isCaptionJobPayload(payload({ audioManifestKey: 'review/v1/3/manifest.json' }))).toBe(true);
    expect(isCaptionJobPayload(payload({ audioManifestKey: 'review/v2/3/manifest.json' }))).toBe(false);
    expect(isCaptionJobPayload(payload({ audioManifestKey: 'captions-work/other-job-1/manifest.json' }))).toBe(false);
    expect(isCaptionJobPayload(payload({ audioManifestKey: 'review/v1/../x/manifest.json' }))).toBe(false);
    expect(isCaptionJobPayload(payload({ model: 'https://evil' }))).toBe(false);
  });

  it('Whisper refuses to run under test (owner rule: no AI spend in tests)', () => {
    expect(() => new WhisperCaptionAsr({ run: jest.fn() }, '@cf/openai/whisper-large-v3-turbo', { REPORTS_DB: {} as never })).toThrow(/Refusing/);
  });
});

describe('hallucination filter', () => {
  it('collapses word loops and runs of 3+ identical segments, keeps a repeated ayah', () => {
    expect(collapseLoops('نعم نعم نعم نعم نعم ثم')).toBe('نعم ثم');
    expect(collapseLoops('الله اكبر الله اكبر')).toBe('الله اكبر الله اكبر');
    const seg = (text: string, startMs: number) => ({ startMs, endMs: startMs + 1000, text });
    expect(filterTranscript([seg('a b', 0), seg('a b', 1000)]).map((s) => s.text)).toEqual(['a b', 'a b']);
    const loop = filterTranscript([seg('x y', 0), seg('x y', 1000), seg('x y', 2000), seg('x y', 3000), seg('z', 4000)]);
    expect(loop).toEqual([{ startMs: 0, endMs: 4000, text: 'x y' }, seg('z', 4000)]);
    expect(filterTranscript([seg('Thank you.', 0), seg('  ', 1000), seg('اشتركوا في القناة!', 2000)])).toEqual([]);
  });
});
