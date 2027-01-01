/**
 * The "caption budget is spent" notice says so only when the ledger does (captions/budget-notice.ts).
 * A job that waits its turn behind older videos is in `waiting_budget` too: on 2027-01-01 at 00:17 UTC
 * production reported January's budget as spent, 17 minutes after the reset, with money left.
 * Real SQL (node:sqlite) for the jobs, the settings and the ledger; no AI.
 */
import { createLogger } from '@al-ummah/logger';
import { checkCaptionBudget, runCaptionBudgetNotice } from '../captions/budget-notice';
import { captionBudgetCap } from '../captions/budget-order';
import { resetLiveBudgetCache } from '../captions/budget-settings';
import { reserveBudget } from '../moderation/budget';
import { USD_PER_NEURON } from '../moderation/pricing';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const logger = createLogger('processor-test', { logLevel: 'error' });
const NOW = Date.parse('2027-01-01T00:17:30Z');
const CAP = 100 / USD_PER_NEURON;
const KEY = 'caption-budget:2027-01';

type Db = ReturnType<typeof createSqliteD1>;

function setup(settings: Record<string, unknown> = { monthlyBudgetUsd: 100, budgetDailyShare: null }) {
  resetLiveBudgetCache();
  const SEARCH_DB = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  SEARCH_DB.raw.exec(
    "CREATE TABLE caption_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at TEXT NOT NULL, requested_by TEXT NOT NULL, kind TEXT NOT NULL, waived INTEGER NOT NULL DEFAULT 0, origin TEXT, bulk_run INTEGER NOT NULL DEFAULT 0, kids_media TEXT)",
  );
  SEARCH_DB.raw.exec('CREATE TABLE caption_settings (path TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL)');
  for (const [path, value] of Object.entries(settings)) SEARCH_DB.raw.prepare("INSERT INTO caption_settings (path, value, updated_at) VALUES (?, ?, 'now')").run(path, JSON.stringify(value));
  const REPORTS_DB = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  return { SEARCH_DB, REPORTS_DB, env: { SEARCH_DB, REPORTS_DB, ENVIRONMENT: 'production', ERRORS_INGEST_URL: 'https://admin.example/internal/errors', INTERNAL_API_KEY: 'k' } as never };
}
const waiting = (db: Db, id: string, updatedAt: string, origin: 'person' | 'import' = 'import') =>
  db.raw.prepare("INSERT INTO caption_jobs (id, status, updated_at, requested_by, kind, origin) VALUES (?, 'waiting_budget', ?, 'usr_1', 'translate', ?)").run(id, updatedAt, origin);

describe('the caption budget notice reads the ledger', () => {
  beforeEach(() => {
    globalThis.fetch = jest.fn(async () => new Response('{}')) as never;
  });
  const bodies = () => (globalThis.fetch as jest.Mock).mock.calls.map((c) => JSON.parse(String(c[1].body)));
  const events = () => bodies().flatMap((b) => b.events ?? []);
  const resolved = () => bodies().flatMap((b) => b.resolved ?? []).map((r: { key: string }) => r.key);

  it('says nothing while money is left: the jobs wait their turn. December’s spending does not count', async () => {
    const s = setup();
    waiting(s.SEARCH_DB, 'woke', '2027-01-01T00:12:00.000Z');
    waiting(s.SEARCH_DB, 'asleep', '2026-12-31T13:00:00.000Z');
    await reserveBudget(s.REPORTS_DB, null, CAP, Date.parse('2026-12-31T23:59:59Z'), 'captions', 'month');
    await reserveBudget(s.REPORTS_DB, null, CAP * 0.07, NOW, 'captions', 'month');
    expect(await runCaptionBudgetNotice(s.env, undefined, logger, NOW)).toEqual({ waiting: 2, today: 1 });
    expect(events()).toEqual([]);
    // One reported in error, or from before the budget grew, closes by itself; so does last month's
    expect(resolved()).toEqual(expect.arrayContaining([KEY, 'caption-budget:2026-12']));
  });

  it('reports once the share of automatic and imported jobs is spent, and says that people’s jobs still run', async () => {
    const s = setup();
    waiting(s.SEARCH_DB, 'import', '2027-01-01T00:12:00.000Z');
    await reserveBudget(s.REPORTS_DB, null, captionBudgetCap(CAP, true), NOW, 'captions', 'month');
    await runCaptionBudgetNotice(s.env, undefined, logger, NOW);
    expect(events()).toHaveLength(1);
    expect(events()[0].action).toMatchObject({ key: KEY, title: "This month's caption budget for automatic and imported jobs is spent" });
    expect(events()[0].message).toContain('The rest of the budget is left for jobs people start, which still run.');
  });

  it('a person’s job that waits its turn is no reason to report that share', async () => {
    const s = setup();
    waiting(s.SEARCH_DB, 'mine', '2027-01-01T00:12:00.000Z', 'person');
    await reserveBudget(s.REPORTS_DB, null, captionBudgetCap(CAP, true), NOW, 'captions', 'month');
    await runCaptionBudgetNotice(s.env, undefined, logger, NOW);
    expect(events()).toEqual([]);
  });

  it('reports the whole budget once it is spent', async () => {
    const s = setup();
    waiting(s.SEARCH_DB, 'mine', '2027-01-01T00:12:00.000Z', 'person');
    await reserveBudget(s.REPORTS_DB, null, CAP, NOW, 'captions', 'month');
    await runCaptionBudgetNotice(s.env, undefined, logger, NOW);
    expect(events().map((e) => e.action.title)).toEqual(["This month's caption budget is spent"]);
    expect(events()[0].message).not.toContain('still run');
  });

  it('an item closed earlier in the month does not hide the day the budget is really spent; an open or dismissed one is not repeated', async () => {
    for (const [status, reports] of [['resolved', 1], ['open', 0], ['dismissed', 0]] as const) {
      (globalThis.fetch as jest.Mock).mockClear();
      const s = setup();
      waiting(s.SEARCH_DB, 'import', '2027-01-20T00:12:00.000Z');
      await reserveBudget(s.REPORTS_DB, null, CAP, NOW, 'captions', 'month');
      s.REPORTS_DB.raw.exec('PRAGMA foreign_keys = OFF');
      s.REPORTS_DB.raw
        .prepare("INSERT INTO error_actions (id, group_id, environment, item_key, app, source, title, status, created_at, updated_at) VALUES ('a', 'g', 'production', ?, 'processor', 'queue', 't', ?, 'now', 'now')")
        .run(KEY, status);
      await runCaptionBudgetNotice(s.env, undefined, logger, Date.parse('2027-01-20T10:17:00Z'));
      expect([status, events().length]).toEqual([status, reports]);
    }
  });

  it('uses the default monthly budget when an admin saved only the daily limit, never a budget of zero', async () => {
    const s = setup({ budgetDailyShare: null });
    waiting(s.SEARCH_DB, 'import', '2027-01-01T00:12:00.000Z');
    await runCaptionBudgetNotice(s.env, undefined, logger, NOW);
    expect(events()).toEqual([]);
  });

  it('claims nothing when the ledger cannot be read', async () => {
    const s = setup();
    waiting(s.SEARCH_DB, 'import', '2027-01-01T00:12:00.000Z');
    s.REPORTS_DB.raw.exec('DROP TABLE ai_budget_daily');
    expect(await runCaptionBudgetNotice(s.env, undefined, createLogger('t', { logLevel: 'silent' as never }), NOW)).toBeNull();
    expect(bodies()).toEqual([]);
  });

  it('Check again closes the item when money is left, and keeps it open when it is not', async () => {
    const s = setup();
    waiting(s.SEARCH_DB, 'import', '2027-01-01T00:12:00.000Z');
    const left = await checkCaptionBudget(s.env, undefined, logger, NOW);
    expect([left.status, await left.json()]).toEqual([200, { waiting: 1, spent: false }]);
    expect(resolved()).toContain(KEY);
    await reserveBudget(s.REPORTS_DB, null, CAP, NOW, 'captions', 'month');
    expect((await checkCaptionBudget(s.env, undefined, logger, NOW)).status).toBe(409);
  });
});
