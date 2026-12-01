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
  const searchDb = (row: { n: number; translate: number }) => ({ prepare: jest.fn(() => ({ first: async () => row })) });
  const env = (db: unknown) => ({ SEARCH_DB: db as never, ERRORS_INGEST_URL: 'https://admin.example/internal/errors', INTERNAL_API_KEY: 'k' });
  beforeEach(() => {
    globalThis.fetch = jest.fn(async () => new Response('{}')) as never;
  });
  const bodies = () => (globalThis.fetch as jest.Mock).mock.calls.map((c) => JSON.parse(String(c[1].body)));

  it('keeps one item a day with how many jobs wait, and resolves yesterday\'s', async () => {
    const db = searchDb({ n: 549, translate: 540 });
    const now = Date.UTC(2026, 12 - 1, 1, 13, 17);
    expect(await runCaptionBudgetNotice(env(db), undefined, logger, now)).toEqual({ waiting: 549 });
    expect(await runCaptionBudgetNotice(env(db), undefined, logger, now + 3_600_000)).toEqual({ waiting: 549 });
    const events = bodies().flatMap((b) => b.events ?? []);
    // One item (one key) a day however many jobs wait: the same key each hour updates it
    expect(new Set(events.map((e) => e.action.key))).toEqual(new Set([captionBudgetNoticeKey('2026-12-01')]));
    expect(events[0].action.title).toBe("Today's caption budget is spent");
    expect(events[0].message).toMatch(/^549 caption jobs wait for the caption budget to reset at 00:00 UTC \(540 translation, 9 transcription\)/);
    expect(bodies().flatMap((b) => b.resolved ?? [])).toContainEqual({ key: captionBudgetNoticeKey('2026-11-30') });
  });

  it('reports nothing when no job waits, and resolves the open items', async () => {
    const now = Date.UTC(2026, 11, 2, 1, 17);
    expect(await runCaptionBudgetNotice(env(searchDb({ n: 0, translate: 0 })), undefined, logger, now)).toEqual({ waiting: 0 });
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
