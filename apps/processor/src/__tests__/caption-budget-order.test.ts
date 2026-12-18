/**
 * Oldest first (captions/budget-order.ts): only the jobs of the oldest videos in the queue spend the
 * caption budget, a few at a time, and a job past its fair share goes to the back of the line.
 * Real SQL (node:sqlite); no AI.
 */
import { createLogger } from '@al-ummah/logger';
import { reserveBudget } from '../moderation/budget';
import {
  CAPTION_BUDGET_LANES,
  CAPTION_JOB_FAIR_SHARE,
  CAPTION_TURN_WAIT_SECONDS,
  CAPTION_TURN_WAIT_SPREAD_SECONDS,
  captionJobBudgetFeature,
  captionTurnWaitSeconds,
  hasCaptionBudgetTurn,
  CAPTION_JOB_SPEND_RETENTION_DAYS,
  purgeCaptionJobSpendRows,
  recordCaptionJobSpend,
} from '../captions/budget-order';
import { runCaptionSpendRetention } from '../index';
import type { QueueEnvironment } from '../types';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const logger = createLogger('processor-test', { logLevel: 'error' });
const NOW = Date.parse('2026-12-06T12:00:00Z');
const CAP = 1_000;

/** SEARCH_DB with only the columns of caption_jobs the order reads. */
function searchDb() {
  const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  db.raw.exec('CREATE TABLE caption_jobs (id TEXT PRIMARY KEY, video_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL)');
  return db;
}
function job(db: ReturnType<typeof createSqliteD1>, id: string, video: string, status: string, minute: number) {
  db.raw.prepare('INSERT INTO caption_jobs (id, video_id, status, created_at) VALUES (?, ?, ?, ?)').run(id, video, status, new Date(Date.parse('2026-11-30T00:00:00Z') + minute * 60_000).toISOString());
}
function setup() {
  const SEARCH_DB = searchDb();
  const REPORTS_DB = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  return { SEARCH_DB, REPORTS_DB, env: { SEARCH_DB, REPORTS_DB } };
}
const turn = (env: ReturnType<typeof setup>['env'], id: string, period: 'day' | 'month' = 'day', cap: number | null = CAP) => hasCaptionBudgetTurn(env, id, cap, NOW, period, logger);

describe('caption budget order', () => {
  it('gives the budget to the oldest videos first, whole videos (their translations came later) before newer ones', async () => {
    const { SEARCH_DB, env } = setup();
    // An import: six videos transcribed; v1 and v2 are done transcribing and their translations were queued later
    job(SEARCH_DB, 't1', 'v1', 'ready', 0);
    job(SEARCH_DB, 't2', 'v2', 'ready', 1);
    for (let v = 3; v <= 6; v++) job(SEARCH_DB, `t${v}`, `v${v}`, 'waiting_budget', v - 1);
    job(SEARCH_DB, 'v1-ar', 'v1', 'waiting_budget', 100);
    job(SEARCH_DB, 'v1-fr', 'v1', 'queued', 101);
    job(SEARCH_DB, 'v2-ar', 'v2', 'translating', 102);
    expect(CAPTION_BUDGET_LANES).toBe(4);
    // v1's and v2's translations go first although they were queued after t3..t6; then t3
    expect(await turn(env, 'v1-ar')).toBe(true);
    expect(await turn(env, 'v1-fr')).toBe(true);
    expect(await turn(env, 'v2-ar')).toBe(true);
    expect(await turn(env, 't3')).toBe(true);
    expect(await turn(env, 't4')).toBe(false);
    expect(await turn(env, 't6')).toBe(false);
    // A finished job frees its lane for the next in line
    SEARCH_DB.raw.prepare("UPDATE caption_jobs SET status = 'ready' WHERE id = 'v1-ar'").run();
    expect(await turn(env, 't4')).toBe(true);
    expect(await turn(env, 't5')).toBe(false);
  });

  it('a job past its fair share of the period goes to the back of the line, and spends again when nobody else can', async () => {
    const { SEARCH_DB, REPORTS_DB, env } = setup();
    for (let i = 1; i <= 5; i++) job(SEARCH_DB, `j${i}`, `v${i}`, 'waiting_budget', i);
    expect(await turn(env, 'j5')).toBe(false);
    await recordCaptionJobSpend(REPORTS_DB, 'j1', CAP * CAPTION_JOB_FAIR_SHARE, NOW, logger);
    expect(await turn(env, 'j1')).toBe(false);
    expect(await turn(env, 'j5')).toBe(true);
    // Tomorrow is a new period: j1 is first again
    expect(await hasCaptionBudgetTurn(env, 'j1', CAP, NOW + 86_400_000, 'day', logger)).toBe(true);
    // With no daily limit the share counts over the month
    expect(await turn(env, 'j1', 'month')).toBe(false);
    // Alone in the queue, a job past its share still spends (the budget is not left unused)
    for (let i = 2; i <= 5; i++) SEARCH_DB.raw.prepare("UPDATE caption_jobs SET status = 'ready' WHERE id = ?").run(`j${i}`);
    expect(await turn(env, 'j1')).toBe(true);
  });

  it('a job step counts against the job’s own row only, never the shared cap', async () => {
    const { REPORTS_DB } = setup();
    await recordCaptionJobSpend(REPORTS_DB, 'j1', 40, NOW, logger);
    await recordCaptionJobSpend(REPORTS_DB, 'j1', 2, NOW, logger);
    const row = REPORTS_DB.raw.prepare('SELECT reserved FROM ai_budget_daily WHERE day = ? AND feature = ?').get('2026-12-06', captionJobBudgetFeature('j1')) as { reserved: number };
    expect(row.reserved).toBe(42);
    expect(REPORTS_DB.raw.prepare("SELECT COUNT(*) AS n FROM ai_budget_daily WHERE feature = 'captions'").get()).toEqual({ n: 0 });
    expect(await reserveBudget(REPORTS_DB, 50, 10, NOW, 'captions')).toBe(true);
  });

  it('never stalls a job: no cap, no SEARCH_DB, an unreadable queue, or a job not in a spending state all spend', async () => {
    const { SEARCH_DB, env } = setup();
    for (let i = 1; i <= 5; i++) job(SEARCH_DB, `j${i}`, `v${i}`, 'waiting_budget', i);
    expect(await turn(env, 'j5', 'day', null)).toBe(true);
    expect(await hasCaptionBudgetTurn({ REPORTS_DB: env.REPORTS_DB }, 'j5', CAP, NOW, 'day', logger)).toBe(true);
    const broken = { ...env, SEARCH_DB: createSqliteD1(REPORTS_MIGRATIONS_DIR) }; // no caption_jobs table
    expect(await hasCaptionBudgetTurn(broken, 'j5', CAP, NOW, 'day', logger)).toBe(true);
    job(SEARCH_DB, 'x', 'vx', 'extracting', 99);
    expect(await turn(env, 'x')).toBe(true);
    expect(await turn(env, 'unknown')).toBe(true);
  });

  it('a job waiting its turn asks again in ten to twenty minutes', () => {
    expect(captionTurnWaitSeconds(() => 0)).toBe(CAPTION_TURN_WAIT_SECONDS);
    expect(captionTurnWaitSeconds(() => 0.999)).toBeLessThan(CAPTION_TURN_WAIT_SECONDS + CAPTION_TURN_WAIT_SPREAD_SECONDS);
    expect(CAPTION_TURN_WAIT_SECONDS).toBe(600);
  });
});

describe('caption job spend retention (daily cron)', () => {
  const rows = (db: ReturnType<typeof createSqliteD1>) => db.raw.prepare('SELECT day, feature FROM ai_budget_daily ORDER BY day, feature').all() as Array<{ day: string; feature: string }>;
  function seed(db: ReturnType<typeof createSqliteD1>) {
    const put = db.raw.prepare('INSERT INTO ai_budget_daily (day, feature, reserved) VALUES (?, ?, 1)');
    for (let i = 0; i < 5; i++) put.run('2026-10-01', captionJobBudgetFeature(`old${i}`));
    put.run('2026-10-31', captionJobBudgetFeature('edge')); // 36 days before NOW: deleted
    put.run('2026-11-01', captionJobBudgetFeature('kept')); // 35 days before NOW: kept
    put.run('2026-10-01', 'captions'); // the shared cap's row: never touched here
    put.run('2026-10-01', 'moderation');
  }

  it('deletes job rows older than 35 days in bounded rounds, never the shared rows, and is idempotent', async () => {
    const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
    seed(db);
    expect(CAPTION_JOB_SPEND_RETENTION_DAYS).toBe(35);
    const capped = await purgeCaptionJobSpendRows(db, NOW, { batchSize: 2, maxRounds: 2 });
    expect(capped).toEqual({ deleted: 4, rounds: 2, caughtUp: false, before: '2026-11-01' });
    const rest = await purgeCaptionJobSpendRows(db, NOW, { batchSize: 2, maxRounds: 2 });
    expect(rest).toMatchObject({ deleted: 2, caughtUp: true });
    expect(rows(db)).toEqual([
      { day: '2026-10-01', feature: 'captions' },
      { day: '2026-10-01', feature: 'moderation' },
      { day: '2026-11-01', feature: captionJobBudgetFeature('kept') },
    ]);
    // Again: nothing left to do
    expect(await purgeCaptionJobSpendRows(db, NOW)).toEqual({ deleted: 0, rounds: 1, caughtUp: true, before: '2026-11-01' });
  });

  it('the cron runs it, and a failure goes to the admin Errors page (retried by the next daily run)', async () => {
    const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
    seed(db);
    const env = { REPORTS_DB: db } as unknown as QueueEnvironment;
    expect(await runCaptionSpendRetention(env, undefined, NOW)).toMatchObject({ deleted: 6, caughtUp: true });

    const posted: Array<{ url: string; body: string }> = [];
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      posted.push({ url: String(url), body: String(init?.body) });
      return new Response('{}');
    });
    try {
      const work: Promise<unknown>[] = [];
      const broken = {
        REPORTS_DB: { prepare: () => ({ bind: () => ({ run: async () => { throw new Error('D1 unavailable'); } }) }) },
        ERRORS_INGEST_URL: 'https://admin.example/internal/errors',
        INTERNAL_API_KEY: 'k',
      } as unknown as QueueEnvironment;
      expect(await runCaptionSpendRetention(broken, { waitUntil: (p) => void work.push(p) }, NOW)).toBeNull();
      await Promise.all(work);
      expect(posted).toHaveLength(1);
      expect(posted[0]!.url).toBe('https://admin.example/internal/errors');
      expect(JSON.parse(posted[0]!.body).events[0]).toMatchObject({ app: 'processor', route: 'caption-spend-retention', message: 'D1 unavailable' });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

