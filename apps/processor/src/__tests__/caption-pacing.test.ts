/**
 * Caption pipeline noise and limits (prod errors 2026-12-01): the per-minute pacing of model calls,
 * the one-a-day budget notice and Workers AI's rate-limit answer. Fakes only: no AI, no D1.
 */
import type { Logger } from '@al-ummah/logger';
import { captionBudgetNoticeKey, runCaptionBudgetNotice } from '../captions/budget-notice';
import { purgeModelSlots, takeModelSlot } from '../captions/model-pace';
import { WorkersAiTranslator } from '../captions/translator';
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
  const searchDb = (jobs: { kind: string; updatedAt: string }[]) => ({
    prepare: jest.fn(() => ({
      bind: (midnight: string) => ({
        first: async () => {
          const waiting = jobs.filter((job) => job.updatedAt >= midnight);
          return { n: waiting.length, translate: waiting.filter((job) => job.kind === 'translate').length };
        },
      }),
    })),
  });
  const reportedKeys = new Set<string>();
  const env = (db: unknown) => ({
    SEARCH_DB: db as never,
    REPORTS_DB: {
      prepare: () => ({
        bind: (_environment: string, key: string) => ({ first: async () => reportedKeys.has(key) ? { found: 1 } : null }),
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

  it('reports only the first wait per UTC budget day, across repeated hourly wakes', async () => {
    const jobs = [
      { kind: 'translate', updatedAt: '2026-12-01T13:10:00.000Z' },
      { kind: 'transcribe', updatedAt: '2026-12-01T13:11:00.000Z' },
    ];
    const db = env(searchDb(jobs));
    const now = Date.UTC(2026, 11, 1, 13, 17);
    expect(await runCaptionBudgetNotice(db, undefined, logger, now)).toEqual({ waiting: 2 });
    expect(await runCaptionBudgetNotice(db, undefined, logger, now + 3_600_000)).toEqual({ waiting: 2 });
    const dayTwo = Date.UTC(2026, 11, 2, 0, 17);
    // Yesterday's delayed jobs can still be waiting at the first wake after midnight.
    expect(await runCaptionBudgetNotice(db, undefined, logger, dayTwo)).toEqual({ waiting: 0 });
    const events = () => bodies().flatMap((b) => b.events ?? []);
    expect(events()).toHaveLength(1);
    expect(events()[0].action).toMatchObject({
      key: captionBudgetNoticeKey('2026-12-01'),
      title: "Today's caption budget is spent",
    });
    expect(events()[0].message).toMatch(/^2 caption jobs wait for the caption budget to reset at 00:00 UTC \(1 translation, 1 transcription\)/);
    expect(bodies().flatMap((b) => b.resolved ?? [])).toContainEqual({ key: captionBudgetNoticeKey('2026-12-01') });

    jobs[0].updatedAt = '2026-12-02T01:15:00.000Z';
    expect(await runCaptionBudgetNotice(db, undefined, logger, dayTwo + 3_600_000)).toEqual({ waiting: 1 });
    expect(events().map((e) => e.action.key)).toEqual([captionBudgetNoticeKey('2026-12-01'), captionBudgetNoticeKey('2026-12-02')]);
  });

  it('reports nothing when no job waits, and resolves the open items', async () => {
    const now = Date.UTC(2026, 11, 2, 1, 17);
    expect(await runCaptionBudgetNotice(env(searchDb([])), undefined, logger, now)).toEqual({ waiting: 0 });
    expect(bodies().flatMap((b) => b.events ?? [])).toHaveLength(0);
    expect(bodies().flatMap((b) => b.resolved ?? [])).toEqual([{ key: captionBudgetNoticeKey('2026-12-02') }, { key: captionBudgetNoticeKey('2026-12-01') }]);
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
