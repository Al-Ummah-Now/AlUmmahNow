/**
 * Waking caption jobs asleep until the caption budget's reset (captions/budget-resume.ts): a larger
 * budget wakes them in priority order (a person's transcriptions, a person's translations, then
 * automatic and imported jobs), a page at a time and only while their budget lasts; the old delayed
 * message of a woken job is a no-op. Real SQL (node:sqlite), an R2 stand-in with etags; no AI.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '@al-ummah/logger';
import { MessageType, type CaptionJobPayload } from '@al-ummah/shared-types';
import { reserveBudget } from '../moderation/budget';
import { USD_PER_NEURON } from '../moderation/pricing';
import { captionBudgetCap } from '../captions/budget-order';
import { resetLiveBudgetCache } from '../captions/budget-settings';
import {
  CAPTION_RESUME_PAGE,
  CAPTION_RESUME_ROUND_SECONDS,
  captionWaitingKey,
  claimCaptionSleep,
  processCaptionBudgetResumeMessages,
  recordCaptionSleep,
  resumeWaitingCaptionJobs,
} from '../captions/budget-resume';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const logger = createLogger('processor-test', { logLevel: 'error' });
const NOW = Date.parse('2026-12-20T15:00:00Z');
/** $3 a day ($90 a month over 30 days) */
const DAILY_USD = 3;
const CAP = DAILY_USD / USD_PER_NEURON;

class Bucket {
  store = new Map<string, { value: string; etag: string }>();
  n = 0;
  async get(key: string) {
    const v = this.store.get(key);
    return v ? { text: async () => v.value, etag: v.etag } : null;
  }
  async put(key: string, value: string, opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
    const cur = this.store.get(key);
    if (opts?.onlyIf?.etagMatches && cur?.etag !== opts.onlyIf.etagMatches) return null;
    this.store.set(key, { value, etag: `e${++this.n}` });
    return { key };
  }
}

const payload = (jobId: string, over: Partial<CaptionJobPayload> = {}): CaptionJobPayload => ({
  jobId,
  videoId: `v-${jobId}`,
  language: 'ar',
  replace: false,
  requestedBy: 'usr_admin',
  audioManifestKey: `captions-work/${jobId}/manifest.json`,
  nextChunk: 2,
  model: '@cf/openai/whisper-large-v3-turbo',
  dailyBudgetUsd: DAILY_USD,
  requestedAt: '2026-12-19T00:00:00.000Z',
  ...over,
});

function setup() {
  resetLiveBudgetCache();
  const SEARCH_DB = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  SEARCH_DB.raw.exec(
    "CREATE TABLE caption_jobs (id TEXT PRIMARY KEY, video_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, requested_by TEXT NOT NULL, kind TEXT NOT NULL, waived INTEGER NOT NULL DEFAULT 0, origin TEXT, subject_id TEXT NOT NULL DEFAULT '', finished_at TEXT, bulk_run INTEGER NOT NULL DEFAULT 0, kids_media TEXT)",
  );
  SEARCH_DB.raw.exec(readFileSync(join(__dirname, '../../../api-videos/migrations/search/0176_caption_budget_resumes.sql'), 'utf8'));
  SEARCH_DB.raw.exec('CREATE TABLE caption_settings (path TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL)');
  SEARCH_DB.raw.prepare("INSERT INTO caption_settings (path, value, updated_at) VALUES ('monthlyBudgetUsd', ?, 'now'), ('budgetDailyShare', '30', 'now')").run(String(DAILY_USD * 30));
  const REPORTS_DB = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  const REVIEW_MEDIA = new Bucket();
  const sent: Array<{ message: { type: number; payload: Record<string, unknown> }; options?: { delaySeconds?: number } }> = [];
  const MESSAGE_QUEUE = { send: async (message: never, options?: { delaySeconds?: number }) => void sent.push({ message, ...(options ? { options } : {}) }) };
  const env = { SEARCH_DB, REPORTS_DB, REVIEW_MEDIA, MESSAGE_QUEUE };
  let minute = 0;
  /** A waiting job, asleep until the reset with its next message recorded (as job.ts / translate.ts do) */
  const sleeping = async (id: string, row: { kind: 'transcribe' | 'translate'; origin: string | null; requestedBy?: string; waived?: 0 | 1; bulkOf?: string }) => {
    SEARCH_DB.raw
      .prepare('INSERT INTO caption_jobs (id, video_id, status, created_at, requested_by, kind, waived, origin, bulk_run, subject_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, `v-${id}`, 'waiting_budget', new Date(Date.parse('2026-12-01T00:00:00Z') + minute++ * 60_000).toISOString(), row.requestedBy ?? 'usr_admin', row.kind, row.waived ?? 1, row.origin, row.bulkOf ? 1 : 0, row.bulkOf ?? '');
    return recordCaptionSleep(REVIEW_MEDIA, MessageType.CaptionJob, payload(id, { requestedBy: row.requestedBy ?? 'usr_admin' }), NOW);
  };
  return { env, sent, sleeping, SEARCH_DB, REPORTS_DB, REVIEW_MEDIA };
}

const IMPORT = { kind: 'translate' as const, origin: null, waived: 1 as const };

describe('waking caption jobs asleep until the budget reset', () => {
  it('a larger budget wakes them in priority order, at most a page a round, and the next round follows', async () => {
    const s = setup();
    for (let i = 0; i < 23; i++) await s.sleeping(`imp${i}`, IMPORT);
    // People asked later, after the imported backlog
    await s.sleeping('mine-tr', { kind: 'translate', origin: 'person', requestedBy: 'usr_owner', waived: 0 });
    await s.sleeping('mine', { kind: 'transcribe', origin: 'person', requestedBy: 'usr_owner', waived: 0 });
    const round = await resumeWaitingCaptionJobs(s.env, logger, NOW);
    expect(round).toMatchObject({ woken: CAPTION_RESUME_PAGE, more: true });
    const woken = s.sent.map((m) => m.message.payload.jobId);
    expect(woken.slice(0, 3)).toEqual(['mine', 'mine-tr', 'imp0']);
    expect(woken).toHaveLength(20);
    // Sent at once, as the job's own next message (same chunk), without the old sleep
    expect(s.sent.every((m) => m.options === undefined && m.message.type === MessageType.CaptionJob)).toBe(true);
    expect(s.sent[0]!.message.payload).toMatchObject({ jobId: 'mine', nextChunk: 2 });
    expect(s.sent[0]!.message.payload.sleep).toBeUndefined();

    // Through the queue: the next round is queued for the jobs left
    s.sent.length = 0;
    const ack = jest.fn();
    await processCaptionBudgetResumeMessages([{ body: { type: MessageType.CaptionBudgetResume, payload: { reason: 'settings', requestedAt: 'now' } }, ack, retry: jest.fn() }], s.env, undefined, logger, () => NOW);
    expect(ack).toHaveBeenCalled();
    const rest = s.sent.filter((m) => m.message.type === MessageType.CaptionJob).map((m) => m.message.payload.jobId);
    expect(rest).toEqual(['imp18', 'imp19', 'imp20', 'imp21', 'imp22']);
    // Every sleeper woke: no further round
    expect(s.sent.filter((m) => m.message.type === MessageType.CaptionBudgetResume)).toHaveLength(0);
    // Again (a repeated delivery): everything is claimed, nothing is sent twice
    s.sent.length = 0;
    expect(await resumeWaitingCaptionJobs(s.env, logger, NOW)).toMatchObject({ woken: 0, more: false });
    expect(s.sent).toHaveLength(0);
  });

  it('wakes single jobs, then bulk runs in turn between creators, then the rest; bulk runs use the share automatic and imported jobs cannot', async () => {
    const seed = async () => {
      const s = setup();
      await s.sleeping('imp', IMPORT);
      const run = (id: string, creator: string) => s.sleeping(id, { kind: 'transcribe', origin: 'person', requestedBy: 'usr_admin', waived: 0, bulkOf: creator });
      for (let i = 0; i < 3; i++) await run(`a${i}`, 'usr_a');
      for (let i = 0; i < 2; i++) await run(`b${i}`, 'usr_b');
      await s.sleeping('single', { kind: 'translate', origin: 'person', requestedBy: 'usr_c', waived: 0 });
      return s;
    };
    const s = await seed();
    await resumeWaitingCaptionJobs(s.env, logger, NOW);
    expect(s.sent.map((m) => m.message.payload.jobId)).toEqual(['single', 'a0', 'b0', 'a1', 'b1', 'a2', 'imp']);
    const t = await seed();
    expect(await reserveBudget(t.REPORTS_DB, CAP, captionBudgetCap(CAP, true), NOW, 'captions')).toBe(true);
    expect(await resumeWaitingCaptionJobs(t.env, logger, NOW)).toMatchObject({ woken: 6, more: false });
    expect(t.sent.map((m) => m.message.payload.jobId)).not.toContain('imp');
  });

  it('wakes them under the default monthly budget when an admin saved only the daily limit', async () => {
    const s = setup();
    s.SEARCH_DB.raw.exec("DELETE FROM caption_settings; INSERT INTO caption_settings (path, value, updated_at) VALUES ('budgetDailyShare', 'null', 'now')");
    await s.sleeping('imp0', IMPORT);
    expect(await resumeWaitingCaptionJobs(s.env, logger, NOW)).toMatchObject({ woken: 1 });
  });

  it('queues the next round while sleepers are left', async () => {
    const s = setup();
    for (let i = 0; i < CAPTION_RESUME_PAGE + 3; i++) await s.sleeping(`imp${i}`, IMPORT);
    await processCaptionBudgetResumeMessages([{ body: { type: MessageType.CaptionBudgetResume, payload: { reason: 'settings', requestedAt: 'now' } }, ack: jest.fn(), retry: jest.fn() }], s.env, undefined, logger, () => NOW);
    const next = s.sent.find((m) => m.message.type === MessageType.CaptionBudgetResume)!;
    expect(next.options).toEqual({ delaySeconds: CAPTION_RESUME_ROUND_SECONDS });
    expect(next.message.payload).toMatchObject({ round: 1 });
  });

  it('wakes only a person’s jobs once the bulk share is spent, and nothing once the whole budget is', async () => {
    const s = setup();
    await s.sleeping('imp0', IMPORT);
    await s.sleeping('mine', { kind: 'transcribe', origin: 'person', requestedBy: 'usr_owner', waived: 0 });
    // The imported backlog used 80% of the day: the people's share is left
    expect(await reserveBudget(s.REPORTS_DB, CAP, captionBudgetCap(CAP, true), NOW, 'captions')).toBe(true);
    expect(await resumeWaitingCaptionJobs(s.env, logger, NOW)).toMatchObject({ woken: 1, more: false });
    expect(s.sent.map((m) => m.message.payload.jobId)).toEqual(['mine']);
    // The whole budget spent: nothing wakes, nothing is claimed
    const t = setup();
    await t.sleeping('mine', { kind: 'transcribe', origin: 'person', requestedBy: 'usr_owner', waived: 0 });
    expect(await reserveBudget(t.REPORTS_DB, CAP, CAP, NOW, 'captions')).toBe(true);
    expect(await resumeWaitingCaptionJobs(t.env, logger, NOW)).toMatchObject({ woken: 0, more: false, stopped: 'budget_spent' });
    expect(t.sent).toHaveLength(0);
  });

  it('the old delayed message of a woken job is a no-op; of a job that slept again only the newest runs, once', async () => {
    const s = setup();
    const old = await s.sleeping('mine', { kind: 'transcribe', origin: 'person', requestedBy: 'usr_owner', waived: 0 });
    expect(old.sleep).toEqual(expect.any(String));
    await resumeWaitingCaptionJobs(s.env, logger, NOW);
    expect(await claimCaptionSleep(s.REVIEW_MEDIA, 'mine', old.sleep!)).toBe(false);
    // The woken job finds the budget spent and sleeps again: the newest sleep runs at the reset, once
    const again = await recordCaptionSleep(s.REVIEW_MEDIA, MessageType.CaptionJob, payload('mine'), NOW);
    expect(await claimCaptionSleep(s.REVIEW_MEDIA, 'mine', old.sleep!)).toBe(false);
    expect(await claimCaptionSleep(s.REVIEW_MEDIA, 'mine', again.sleep!)).toBe(true);
    expect(await claimCaptionSleep(s.REVIEW_MEDIA, 'mine', again.sleep!)).toBe(false);
    // The job finished and its work was deleted: any old message is a no-op
    s.REVIEW_MEDIA.store.delete(captionWaitingKey('mine'));
    expect(await claimCaptionSleep(s.REVIEW_MEDIA, 'mine', again.sleep!)).toBe(false);
  });

  it('a failure retries with backoff; the last attempt flags the admin with a Retry that queues the wake', async () => {
    const s = setup();
    const broken = { ...s.env, SEARCH_DB: undefined };
    const retry = jest.fn();
    await processCaptionBudgetResumeMessages([{ body: { type: MessageType.CaptionBudgetResume, payload: { reason: 'settings', requestedAt: 'now' } }, attempts: 1, ack: jest.fn(), retry }], broken, undefined, logger, () => NOW);
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    const fetched: Array<{ events?: Array<{ action: { key: string; retry?: { path: string } } }> }> = [];
    globalThis.fetch = jest.fn(async (_u: unknown, init?: RequestInit) => (fetched.push(JSON.parse(String(init?.body))), new Response('{}'))) as never;
    const ack = jest.fn();
    await processCaptionBudgetResumeMessages(
      [{ body: { type: MessageType.CaptionBudgetResume, payload: { reason: 'settings', requestedAt: 'now' } }, attempts: 4, ack, retry: jest.fn() }],
      { ...broken, ERRORS_INGEST_URL: 'https://admin.example/internal/errors', INTERNAL_API_KEY: 'k' } as never,
      undefined,
      logger,
      () => NOW,
    );
    expect(ack).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    const event = fetched.flatMap((b) => b.events ?? [])[0]!;
    expect(event.action).toMatchObject({ key: 'caption-budget-resume', retry: { path: '/internal/captions/budget/resume' } });
  });

  it('records each round on the wake of a save: how many started and how many still wait, for the admin notice', async () => {
    const s = setup();
    for (let i = 0; i < CAPTION_RESUME_PAGE + 712; i++) await s.sleeping(`imp${i}`, IMPORT);
    await s.sleeping('mine', { kind: 'transcribe', origin: 'person', requestedBy: 'usr_owner', waived: 0 });
    s.SEARCH_DB.raw.prepare("INSERT INTO caption_budget_resumes (id, requested_by, requested_at, waiting, updated_at) VALUES ('run1', 'usr_owner', 'now', 733, 'now')").run();
    const read = () => s.SEARCH_DB.raw.prepare("SELECT state, started, still_waiting AS stillWaiting, rounds FROM caption_budget_resumes WHERE id = 'run1'").get();
    expect(read()).toMatchObject({ state: 'queued', started: 0, stillWaiting: null, rounds: 0 });
    const message = (round: number) => ({ body: { type: MessageType.CaptionBudgetResume, payload: { reason: 'settings' as const, round, requestedAt: 'now', runId: 'run1' } }, ack: jest.fn(), retry: jest.fn() });
    await processCaptionBudgetResumeMessages([message(0)], s.env, undefined, logger, () => NOW);
    // Not "733 being started": 20 sent on, 713 still waiting, more rounds follow
    expect(read()).toEqual({ state: 'running', started: CAPTION_RESUME_PAGE, stillWaiting: 733 - CAPTION_RESUME_PAGE, rounds: 1 });
    const next = s.sent.find((m) => m.message.type === MessageType.CaptionBudgetResume)!;
    expect(next.message.payload).toMatchObject({ round: 1, runId: 'run1' });
    // The budget is spent before the next round: it starts none and the wake is done
    await reserveBudget(s.REPORTS_DB, CAP, CAP, NOW, 'captions');
    await processCaptionBudgetResumeMessages([message(1)], s.env, undefined, logger, () => NOW);
    expect(read()).toEqual({ state: 'done', started: CAPTION_RESUME_PAGE, stillWaiting: 733, rounds: 2 });
  });

  it('a wake that gives up is marked failed on its record', async () => {
    const s = setup();
    s.SEARCH_DB.raw.prepare("INSERT INTO caption_budget_resumes (id, requested_at, waiting, updated_at) VALUES ('run2', 'now', 5, 'now')").run();
    const broken = { ...s.env, REVIEW_MEDIA: undefined };
    await processCaptionBudgetResumeMessages(
      [{ body: { type: MessageType.CaptionBudgetResume, payload: { reason: 'settings', requestedAt: 'now', runId: 'run2' } }, attempts: 4, ack: jest.fn(), retry: jest.fn() }],
      broken,
      undefined,
      logger,
      () => NOW,
    );
    expect(s.SEARCH_DB.raw.prepare("SELECT state FROM caption_budget_resumes WHERE id = 'run2'").get()).toEqual({ state: 'failed' });
  });
});
