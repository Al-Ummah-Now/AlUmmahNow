/**
 * Caption pipeline noise and limits (prod errors 2026-12-01): the per-minute pacing of model calls,
 * the one-a-day budget notice and Workers AI's rate-limit answer. Fakes only: no AI, no D1.
 */
import type { Logger } from '@al-ummah/logger';
import { CAPTION_BUDGET_CHECK_PATH, captionBudgetNoticeKey, checkCaptionBudget, describeReset, runCaptionBudgetNotice } from '../captions/budget-notice';
import { purgeModelSlots, takeModelSlot } from '../captions/model-pace';
import { WorkersAiTranslator } from '../captions/translator';
import { resetLiveBudgetCache } from '../captions/budget-settings';
import * as reviewProvider from '../review/provider';

const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), job: jest.fn() } as unknown as Logger;

class Slots {
  rows = new Map<string, number>();
  deleted: unknown[] = [];
  fail = false;
  prepare(sql: string) {
    return {
      bind: (...args: unknown[]) => ({
        first: async () => {
          if (this.fail) throw new Error('no such table: ai_rate_minute');
          const key = `${args[0]}:${args[1]}`;
          this.rows.set(key, (this.rows.get(key) ?? 0) + 1);
          return { n: this.rows.get(key) };
        },
        run: async () => {
          if (sql.startsWith('DELETE')) this.deleted.push(args[0]);
          return {};
        },
      }),
    };
  }
}

describe('model pacing', () => {
  it('grants the minute\'s share, then sends later slots to the minute their number falls in', async () => {
    const db = new Slots();
    const now = Date.UTC(2026, 11, 1, 2, 28, 15);
    const results = [];
    for (let i = 0; i < 7; i++) results.push(await takeModelSlot(db as never, 'caption-translate', 3, now, logger, () => 0));
    expect(results.slice(0, 3)).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    // Slots 4-6 belong to the next minute (45 s away), slot 7 to the one after
    expect(results.slice(3, 6)).toEqual([{ ok: false, delaySeconds: 45 }, { ok: false, delaySeconds: 45 }, { ok: false, delaySeconds: 45 }]);
    expect(results[6]).toEqual({ ok: false, delaySeconds: 105 });
  });

  it('a new minute starts its own count', async () => {
    const db = new Slots();
    const now = Date.UTC(2026, 11, 1, 2, 28, 59);
    expect(await takeModelSlot(db as never, 's', 1, now, logger)).toEqual({ ok: true });
    expect((await takeModelSlot(db as never, 's', 1, now, logger)).ok).toBe(false);
    expect(await takeModelSlot(db as never, 's', 1, now + 1000, logger)).toEqual({ ok: true });
  });

  it('fails open when the table is missing (deploy before migration) and purges old minutes', async () => {
    const db = new Slots();
    db.fail = true;
    expect(await takeModelSlot(db as never, 's', 1, Date.now(), logger)).toEqual({ ok: true });
    expect(logger.warn).toHaveBeenCalled();
    const now = Date.UTC(2026, 11, 1, 3, 0, 0);
    await purgeModelSlots(db as never, now);
    expect(db.deleted).toEqual([Math.floor(now / 60_000) - 60]);
  });
});

describe('caption budget notice (hourly cron)', () => {
  const searchDb = (jobs: { kind: string; updatedAt: string; person?: boolean; bulk?: boolean }[]) => ({
    prepare: jest.fn((sql: string) => ({
      bind: (midnight: string) => ({
        first: async () => {
          // Every job in the list is in waiting_budget; the query counts the whole backlog
          expect(sql).toContain("WHERE status = 'waiting_budget'");
          return {
            n: jobs.length,
            translate: jobs.filter((job) => job.kind === 'translate').length,
            people: jobs.filter((job) => job.person).length,
            bulk: jobs.filter((job) => job.bulk).length,
            today: jobs.filter((job) => job.updatedAt >= midnight).length,
          };
        },
      }),
    })),
  });
  const reportedKeys = new Set<string>();
  const env = (db: unknown) => ({
    SEARCH_DB: db as never,
    REPORTS_DB: {
      // The ledger of these tests: every budget is spent (caption-budget-notice.test.ts has the others)
      prepare: (sql: string) => ({
        bind: (_environment: string, key: string) => ({ first: async () => sql.includes('ai_budget_daily') ? { reserved: 1e12 } : reportedKeys.has(key) ? { found: 1 } : null }),
      }),
    } as never,
    ERRORS_INGEST_URL: 'https://admin.example/internal/errors',
    INTERNAL_API_KEY: 'k',
  });
  beforeEach(() => {
    reportedKeys.clear();
    globalThis.fetch = jest.fn(async (_url, init) => {
      const body = JSON.parse(String(init.body));
      for (const event of body.events ?? []) reportedKeys.add(event.action.key);
      return new Response('{}');
    }) as never;
  });
  const bodies = () => (globalThis.fetch as jest.Mock).mock.calls.map((c) => JSON.parse(String(c[1].body)));
  const events = () => bodies().flatMap((b) => b.events ?? []);
  const resolved = () => bodies().flatMap((b) => b.resolved ?? []);

  it('reports once per UTC budget day with the whole backlog, the reset time and a Check again retry', async () => {
    const jobs = [
      { kind: 'translate', updatedAt: '2026-12-01T13:10:00.000Z' },
      { kind: 'transcribe', updatedAt: '2026-12-01T13:11:00.000Z', person: true },
      // Waiting since yesterday: part of the backlog
      { kind: 'translate', updatedAt: '2026-11-30T20:00:00.000Z' },
    ];
    const db = env(searchDb(jobs));
    const now = Date.UTC(2026, 11, 1, 13, 17);
    expect(await runCaptionBudgetNotice(db, undefined, logger, now)).toEqual({ waiting: 3, today: 2 });
    expect(await runCaptionBudgetNotice(db, undefined, logger, now + 3_600_000)).toEqual({ waiting: 3, today: 2 });
    expect(events()).toHaveLength(1);
    const [event] = events();
    expect(event.action).toMatchObject({
      key: captionBudgetNoticeKey('2026-12-01'),
      source: 'queue',
      title: "Today's caption budget is spent",
      retry: { kind: 'service', service: 'processor', path: CAPTION_BUDGET_CHECK_PATH, body: { day: '2026-12-01' } },
      retryLabel: 'Check again',
    });
    expect(event.message).toMatch(
      /^3 caption jobs wait for the caption budget \(2 translation, 1 transcription\)\. Started by people: 1 \(0 in bulk runs\)\. Jobs started one at a time go first, then bulk runs, and automatic and imported jobs use at most 80% of the budget so the rest stays for people\. The budget resets at 00:00 UTC \(7:00 PM ET\)/,
    );
    expect(event.extra).toMatchObject({ waiting: 3, translate: 2, transcribe: 1, people: 1, bulk: 0, waitingSinceReset: 2, resetAt: '2026-12-02T00:00:00.000Z' });
  });

  it('keeps yesterday\'s item through the wake-up hour, then moves to today\'s', async () => {
    const jobs = [
      { kind: 'translate', updatedAt: '2026-12-01T13:10:00.000Z' },
      { kind: 'translate', updatedAt: '2026-12-01T13:11:00.000Z' },
    ];
    const db = env(searchDb(jobs));
    await runCaptionBudgetNotice(db, undefined, logger, Date.UTC(2026, 11, 1, 13, 17));
    // 00:17 UTC: the jobs still carry yesterday's wait and are about to wake; today's budget isn't spent yet
    expect(await runCaptionBudgetNotice(db, undefined, logger, Date.UTC(2026, 11, 2, 0, 17))).toEqual({ waiting: 2, today: 0 });
    expect(events()).toHaveLength(1);
    expect(resolved()).not.toContainEqual({ key: captionBudgetNoticeKey('2026-12-01') });

    // One woke and ran; the other found today's budget spent and waits again
    jobs.splice(0, 1);
    jobs[0].updatedAt = '2026-12-02T00:40:00.000Z';
    expect(await runCaptionBudgetNotice(db, undefined, logger, Date.UTC(2026, 11, 2, 1, 17))).toEqual({ waiting: 1, today: 1 });
    expect(events().map((e) => e.action.key)).toEqual([captionBudgetNoticeKey('2026-12-01'), captionBudgetNoticeKey('2026-12-02')]);
    expect(events()[1].message).toMatch(/^1 caption job waits for the caption budget \(1 translation, 0 transcription\)/);
    expect(resolved()).toContainEqual({ key: captionBudgetNoticeKey('2026-12-01') });
  });

  it('reports nothing when no job waits, and resolves the open items', async () => {
    const now = Date.UTC(2026, 11, 2, 1, 17);
    expect(await runCaptionBudgetNotice(env(searchDb([])), undefined, logger, now)).toEqual({ waiting: 0, today: 0 });
    expect(events()).toHaveLength(0);
    expect(resolved()).toEqual([{ key: captionBudgetNoticeKey('2026-12-02') }, { key: captionBudgetNoticeKey('2026-12-01') }]);
  });

  it('with no daily limit, counts and reports per UTC month with the 1st as the reset', async () => {
    resetLiveBudgetCache();
    const jobs = [
      { kind: 'translate', updatedAt: '2026-12-03T10:00:00.000Z' },
      // Waiting since last month: part of the backlog, not of this month's spend
      { kind: 'transcribe', updatedAt: '2026-11-29T10:00:00.000Z' },
    ];
    const base = searchDb(jobs);
    let since = '';
    const db = {
      prepare: (sql: string) =>
        sql.includes('caption_settings')
          ? { bind: () => ({ all: async () => ({ results: [{ path: 'budgetDailyShare', value: 'null' }, { path: 'monthlyBudgetUsd', value: '60' }] }) }) }
          : { bind: (start: string) => { since = start; return base.prepare(sql).bind(start); } },
    };
    const now = Date.UTC(2026, 11, 6, 15, 0);
    expect(await runCaptionBudgetNotice(env(db), undefined, logger, now)).toEqual({ waiting: 2, today: 1 });
    expect(since).toBe('2026-12-01T00:00:00.000Z');
    const [event] = events();
    expect(event.action).toMatchObject({ key: captionBudgetNoticeKey('2026-12'), title: "This month's caption budget is spent", retry: { body: { month: '2026-12' } } });
    expect(event.message).toContain('The budget resets at 00:00 UTC on 1 January (7:00 PM ET on 31 December)');
    expect(event.message).toContain('as many as the monthly budget allows');
    expect(event.extra).toMatchObject({ resetAt: '2027-01-01T00:00:00.000Z' });
    // The daily items of the other mode are stale
    expect(resolved()).toEqual(expect.arrayContaining([{ key: captionBudgetNoticeKey('2026-11') }, { key: captionBudgetNoticeKey('2026-12-06') }]));
    resetLiveBudgetCache();
  });

  it('says the reset in Eastern summer time too', () => {
    expect(describeReset(Date.UTC(2026, 6, 2))).toBe('00:00 UTC (8:00 PM ET)');
  });

  it('Check again keeps the item open with the backlog, and resolves it once nothing waits', async () => {
    const now = Date.UTC(2026, 11, 2, 14, 0);
    const busy = await checkCaptionBudget(env(searchDb([{ kind: 'translate', updatedAt: '2026-12-02T01:00:00.000Z' }, { kind: 'translate', updatedAt: '2026-12-02T01:01:00.000Z' }])), undefined, logger, now);
    expect(busy.status).toBe(409);
    expect(await busy.text()).toBe('Still waiting: 2 caption jobs; they resume after the reset at 00:00 UTC (7:00 PM ET)');
    expect(resolved()).toHaveLength(0);

    const empty = await checkCaptionBudget(env(searchDb([])), undefined, logger, now);
    expect(empty.status).toBe(200);
    expect(resolved()).toEqual([{ key: captionBudgetNoticeKey('2026-12-02') }, { key: captionBudgetNoticeKey('2026-12-01') }]);
  });
});

describe('Workers AI rate limit', () => {
  it('3021 is a rate limit (wait), other errors keep their retry rule', async () => {
    const guard = jest.spyOn(reviewProvider, 'assertRealAiAllowed').mockImplementation(() => undefined);
    const run = jest.fn();
    let t: WorkersAiTranslator;
    try {
      t = new WorkersAiTranslator({ run } as never, {});
    } finally {
      guard.mockRestore();
    }
    const batch = { items: [{ id: 'c1', text: 'نص', quran: [] }], context: [] };
    run.mockRejectedValueOnce(new Error('3021: rate limiting: inference request per min rate reached'));
    await expect(t.translate(batch, 'ar', 'en', {}, '@cf/deepseek-ai/deepseek-v4.1-flash-1017', [])).rejects.toMatchObject({ retryable: true, rateLimited: true });
    run.mockRejectedValueOnce(new Error('5007: capacity temporarily exceeded'));
    await expect(t.translate(batch, 'ar', 'en', {}, '@cf/deepseek-ai/deepseek-v4.1-flash-1017', [])).rejects.toMatchObject({ retryable: true, rateLimited: false });
    run.mockRejectedValueOnce(new Error('400 invalid input'));
    await expect(t.translate(batch, 'ar', 'en', {}, '@cf/deepseek-ai/deepseek-v4.1-flash-1017', [])).rejects.toMatchObject({ retryable: false, rateLimited: false });
  });
});
