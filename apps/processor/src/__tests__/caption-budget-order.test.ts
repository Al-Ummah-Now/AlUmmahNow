/**
 * A person's jobs first, then oldest first (captions/budget-order.ts): a job someone started goes
 * before automatic and imported ones, which stop below the share of the cap kept for people; among
 * the rest only the jobs of the oldest videos in the queue spend the caption budget, a few at a time,
 * and a job past its fair share goes to the back of the line. Real SQL (node:sqlite); no AI.
 */
import { createLogger } from '@al-ummah/logger';
import { AUTO_CAPTIONS_REQUESTER } from '@al-ummah/shared-types';
import { isBudgetSpent, reserveBudget } from '../moderation/budget';
import {
  CAPTION_BUDGET_LANES,
  CAPTION_JOB_FAIR_SHARE,
  CAPTION_PERSON_RESERVE_SHARE,
  captionBudgetCap,
  captionBudgetTurn,
  isReserveLimited,
  CAPTION_TURN_WAIT_SECONDS,
  CAPTION_TURN_WAIT_SPREAD_SECONDS,
  captionJobBudgetFeature,
  captionTurnWaitSeconds,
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
  db.raw.exec(
    "CREATE TABLE caption_jobs (id TEXT PRIMARY KEY, video_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, requested_by TEXT NOT NULL DEFAULT 'usr_creator', kind TEXT NOT NULL DEFAULT 'transcribe', waived INTEGER NOT NULL DEFAULT 0, origin TEXT, subject_id TEXT NOT NULL DEFAULT 'usr_creator', finished_at TEXT, bulk_run INTEGER NOT NULL DEFAULT 0, kids_media TEXT)",
  );
  return db;
}
type Who = { origin?: string | null; requestedBy?: string; kind?: 'transcribe' | 'translate'; waived?: 0 | 1 };
function job(db: ReturnType<typeof createSqliteD1>, id: string, video: string, status: string, minute: number, who: Who = {}) {
  db.raw
    .prepare('INSERT INTO caption_jobs (id, video_id, status, created_at, requested_by, kind, waived, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, video, status, new Date(Date.parse('2026-11-30T00:00:00Z') + minute * 60_000).toISOString(), who.requestedBy ?? 'usr_creator', who.kind ?? 'transcribe', who.waived ?? 0, who.origin ?? null);
}
/** One of a bulk run `creator` started (or an admin for them): stored as a person's, with bulk_run set */
function bulkJob(db: ReturnType<typeof createSqliteD1>, id: string, creator: string, minute: number, requestedBy = creator) {
  job(db, id, `v-${id}`, 'waiting_budget', minute, { origin: 'person', requestedBy });
  db.raw.prepare('UPDATE caption_jobs SET bulk_run = 1, subject_id = ? WHERE id = ?').run(creator, id);
}
/** An imported translation queued before the origin column, so origin NULL, waived, by an admin */
const IMPORTED: Who = { origin: null, requestedBy: 'usr_admin', kind: 'translate', waived: 1 };
function setup() {
  const SEARCH_DB = searchDb();
  const REPORTS_DB = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  return { SEARCH_DB, REPORTS_DB, env: { SEARCH_DB, REPORTS_DB } };
}
const turnOf = (env: Parameters<typeof captionBudgetTurn>[0], id: string, cap: number | null = CAP, now = NOW, period: 'day' | 'month' = 'day') =>
  captionBudgetTurn(env, { jobId: id, requestedBy: 'usr_creator' }, cap, now, period, logger);
const turn = async (env: ReturnType<typeof setup>['env'], id: string, period: 'day' | 'month' = 'day', cap: number | null = CAP) => (await turnOf(env, id, cap, NOW, period)).turn;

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
    expect((await turnOf(env, 'j1', CAP, NOW + 86_400_000)).turn).toBe(true);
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
    expect((await turnOf({ REPORTS_DB: env.REPORTS_DB }, 'j5')).turn).toBe(true);
    const broken = { ...env, SEARCH_DB: createSqliteD1(REPORTS_MIGRATIONS_DIR) }; // no caption_jobs table
    expect((await turnOf(broken, 'j5')).turn).toBe(true);
    job(SEARCH_DB, 'x', 'vx', 'extracting', 99);
    expect(await turn(env, 'x')).toBe(true);
    expect(await turn(env, 'unknown')).toBe(true);
  });

  it('a person’s transcription goes first, ahead of a backlog of 730 imported translations of older videos', async () => {
    const { SEARCH_DB, env } = setup();
    for (let i = 0; i < 730; i++) job(SEARCH_DB, `imp${i}`, `old${i % 300}`, 'waiting_budget', i, IMPORTED);
    // The owner starts a transcription in Studio today, on a new video
    job(SEARCH_DB, 'mine', 'new', 'waiting_budget', 20_000, { origin: 'person', requestedBy: 'usr_owner' });
    const mine = await turnOf(env, 'mine');
    expect(mine).toEqual({ turn: true, origin: 'person', limited: false });
    // The imported ones keep their order behind it (whole videos, oldest first): three lanes are left,
    // all for the oldest video's three translations
    const ids = ['imp0', 'imp300', 'imp600', 'imp1', 'imp2', 'imp729'];
    const imported = await Promise.all(ids.map((id) => turnOf(env, id)));
    expect(imported.map((t) => t.turn)).toEqual([true, true, true, false, false, false]);
    expect(imported.every((t) => t.origin === 'import' && t.limited)).toBe(true);
  });

  it('origin comes from the row (older messages carry none); older rows are classified: automatic, imported, a person', async () => {
    const { SEARCH_DB, env } = setup();
    job(SEARCH_DB, 'auto', 'v1', 'queued', 1, { requestedBy: AUTO_CAPTIONS_REQUESTER, waived: 1 });
    job(SEARCH_DB, 'imp', 'v2', 'queued', 2, IMPORTED);
    job(SEARCH_DB, 'creator-tr', 'v3', 'queued', 3, { kind: 'translate' });
    job(SEARCH_DB, 'retried', 'v4', 'queued', 4, { waived: 1 }); // an admin's Retry of a person's transcription
    job(SEARCH_DB, 'new-import', 'v5', 'queued', 5, { origin: 'import', requestedBy: 'usr_admin', kind: 'translate', waived: 1 });
    const origins = await Promise.all(['auto', 'imp', 'creator-tr', 'retried', 'new-import'].map(async (id) => (await turnOf(env, id)).origin));
    expect(origins).toEqual(['auto', 'import', 'person', 'person', 'import']);
    // A person's jobs go first: the creator's translation and the retried transcription before the older automatic job
    expect([await turn(env, 'creator-tr'), await turn(env, 'retried')]).toEqual([true, true]);
    // Unreadable queue: the message's own origin (an automatic requester is held to the limit)
    const broken = { ...env, SEARCH_DB: createSqliteD1(REPORTS_MIGRATIONS_DIR) };
    expect(await captionBudgetTurn(broken, { jobId: 'auto', requestedBy: AUTO_CAPTIONS_REQUESTER }, CAP, NOW, 'day', logger)).toEqual({ turn: true, origin: 'auto', limited: true });
    expect(await captionBudgetTurn(broken, { jobId: 'x', requestedBy: 'usr_admin', origin: 'import' }, CAP, NOW, 'day', logger)).toMatchObject({ limited: true });
  });

  it('three levels: a single job, then a bulk run, then automatic and imported jobs, whatever their age', async () => {
    const { SEARCH_DB, env } = setup();
    job(SEARCH_DB, 'imp', 'old', 'waiting_budget', 0, IMPORTED);
    job(SEARCH_DB, 'auto', 'old2', 'waiting_budget', 1, { origin: 'auto', requestedBy: AUTO_CAPTIONS_REQUESTER });
    for (let i = 0; i < 4; i++) bulkJob(SEARCH_DB, `run${i}`, 'usr_a', 10 + i);
    // Only the bulk run has the lanes; an import or automatic job waits behind all of it
    expect(await Promise.all(['run0', 'run3', 'imp', 'auto'].map((id) => turn(env, id)))).toEqual([true, true, false, false]);
    // A single job asked for last of all goes first, even by the same creator, and takes the run's last lane
    job(SEARCH_DB, 'single', 'new', 'waiting_budget', 99, { origin: 'person', requestedBy: 'usr_a' });
    expect(await Promise.all(['single', 'run0', 'run2', 'run3'].map((id) => turn(env, id)))).toEqual([true, true, true, false]);
    // With as many single jobs as lanes no bulk job runs
    for (let i = 0; i < 3; i++) job(SEARCH_DB, `s${i}`, `n${i}`, 'waiting_budget', 100 + i, { origin: 'person', requestedBy: 'usr_b' });
    expect(await Promise.all(['single', 's2', 'run0'].map((id) => turn(env, id)))).toEqual([true, true, false]);
    // Only the last level is held to the limit; the row wins over an older message's origin
    expect(await turnOf(env, 'run0')).toEqual({ turn: false, origin: 'bulk', limited: false });
    expect([(await turnOf(env, 'imp')).limited, (await turnOf(env, 'auto')).limited]).toEqual([true, true]);
  });

  it('a transcript for the kids check goes after every job people started, and is told apart from automatic captions', async () => {
    const { SEARCH_DB, env } = setup();
    job(SEARCH_DB, 'kids', 'v-kids', 'waiting_budget', 0, { origin: 'auto', requestedBy: 'system:kids-check', waived: 1 });
    SEARCH_DB.raw.prepare("UPDATE caption_jobs SET kids_media = '' WHERE id = 'kids'").run();
    for (let i = 0; i < 2; i++) bulkJob(SEARCH_DB, `run${i}`, 'usr_a', 10 + i);
    job(SEARCH_DB, 'one', 'v1', 'waiting_budget', 50, { origin: 'person' });
    job(SEARCH_DB, 'two', 'v2', 'waiting_budget', 60, { origin: 'person' });
    expect(await turnOf(env, 'kids')).toEqual({ turn: false, origin: 'kids_check', limited: true });
    SEARCH_DB.raw.prepare("UPDATE caption_jobs SET status = 'ready' WHERE id = 'two'").run();
    expect((await turnOf(env, 'kids')).turn).toBe(true);
  });

  it('one creator’s bulk run never holds up another’s: creators take turns, whoever pressed Start', async () => {
    const { SEARCH_DB, env } = setup();
    const lanes = async (ids: string[]) => {
      const waiting = ids.filter((id) => SEARCH_DB.raw.prepare("SELECT 1 FROM caption_jobs WHERE id = ? AND status = 'waiting_budget'").get(id));
      const turns = await Promise.all(waiting.map((id) => turn(env, id)));
      return waiting.filter((_, i) => turns[i]);
    };
    let minute = 5_000;
    const finish = (id: string, status = 'ready') =>
      SEARCH_DB.raw.prepare('UPDATE caption_jobs SET status = ?, finished_at = ? WHERE id = ?').run(status, new Date(Date.parse('2026-12-01T00:00:00Z') + minute++ * 60_000).toISOString(), id);
    for (let i = 0; i < 300; i++) bulkJob(SEARCH_DB, `a${i}`, 'usr_a', i);
    const a = ['a0', 'a1', 'a2', 'a3'];
    expect(await lanes([...a, 'a4'])).toEqual(a);
    // B starts a run later: its first job comes before A's second
    for (let i = 0; i < 3; i++) bulkJob(SEARCH_DB, `b${i}`, 'usr_b', 1_000 + i);
    expect(await lanes([...a, 'b0', 'b1', 'b2'])).toEqual(['a0', 'a1', 'b0', 'b1']);
    // An admin starts the runs of three more channels: their owners each have a turn, not the admin one between them
    for (const c of ['c', 'd', 'e']) for (let i = 0; i < 2; i++) bulkJob(SEARCH_DB, `${c}${i}`, `usr_${c}`, 2_000 + i, 'usr_admin');
    const all = ['a0', 'a1', 'a2', 'b0', 'b1', 'c0', 'c1', 'd0', 'd1', 'e0', 'e1'];
    const first = await lanes(all);
    expect(first).toHaveLength(CAPTION_BUDGET_LANES);
    expect(first).toEqual(['a0', 'b0', 'c0', 'd0']);
    // More creators than lanes: a finished job hands its lane to the creator who waited longest, not to
    // the next job of the same one, although that job is older
    finish('a0');
    expect(await lanes(all)).toEqual(['b0', 'c0', 'd0', 'e0']);
    finish('b0', 'failed');
    expect(await lanes(all)).toEqual(['a1', 'c0', 'd0', 'e0']);
    finish('c0');
    expect(await lanes(all)).toEqual(['a1', 'b1', 'd0', 'e0']);
    // A cancelled job had no turn: its creator keeps the place
    finish('d0', 'cancelled');
    expect(await lanes(all)).toEqual(['a1', 'b1', 'd1', 'e0']);
  });

  it('automatic and imported jobs stop below the share kept for people; a person’s job still runs later that day', async () => {
    const { REPORTS_DB } = setup();
    expect(CAPTION_PERSON_RESERVE_SHARE).toBe(0.2);
    expect(captionBudgetCap(CAP, false)).toBe(CAP);
    expect(captionBudgetCap(CAP, true)).toBe(800);
    expect(captionBudgetCap(null, true)).toBeNull();
    // The bulk backlog spends from the reset until it reaches 80% of the day's cap
    let bulkSteps = 0;
    while (await reserveBudget(REPORTS_DB, captionBudgetCap(CAP, true), 100, NOW, 'captions')) bulkSteps++;
    expect(bulkSteps).toBe(8);
    expect(await isBudgetSpent(REPORTS_DB, captionBudgetCap(CAP, true), NOW, 'captions')).toBe(true);
    // A bulk run a person started is not held to it, nor is a single transcription in the afternoon
    expect([isReserveLimited('person'), isReserveLimited('bulk'), isReserveLimited('auto'), isReserveLimited('import')]).toEqual([false, false, true, true]);
    expect(await isBudgetSpent(REPORTS_DB, captionBudgetCap(CAP, false), NOW, 'captions')).toBe(false);
    expect(await reserveBudget(REPORTS_DB, captionBudgetCap(CAP, false), 100, NOW, 'captions')).toBe(true);
    expect(await reserveBudget(REPORTS_DB, captionBudgetCap(CAP, false), 100, NOW, 'captions')).toBe(true);
    // The cap itself never moves: nobody goes past it
    expect(await reserveBudget(REPORTS_DB, captionBudgetCap(CAP, false), 100, NOW, 'captions')).toBe(false);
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

