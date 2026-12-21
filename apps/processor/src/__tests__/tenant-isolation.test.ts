/** Two brands on the shared queues (wiki AUN-TENANTS 3.2): each message works on its own brand's data and budget. */
import { registerTestTenant } from '@al-ummah/tenancy';
import { runWithTenant, tenantEnv } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../../packages/tenancy/test/fixture';
import worker from '../index';
import { liveBudget } from '../captions/budget-settings';
import { listDeadLetters } from '../dlq/store';
import { reserveBudget } from '../moderation/budget';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const ctx = { waitUntil: () => undefined };
let remove = () => {};
beforeAll(() => { remove = registerTestTenant(testTenant()); });
afterAll(() => remove());

const queued = (id: string, body: unknown) => ({ id, body, attempts: 1, timestamp: new Date(0), ack: jest.fn(), retry: jest.fn() });

it('a mixed batch is stored by brand, and each message is settled', async () => {
  const env = { ENVIRONMENT: 'qa', LOG_LEVEL: 'silent', NOTIFICATIONS_DB: createSqliteD1(), NOTIFICATIONS_DB__TESTBRAND: createSqliteD1() };
  const job = (id: string) => ({ id, type: 1, timestamp: 1, payload: {} });
  const messages = [queued('q1', job('home')), queued('q2', { __aunTenant: 'testbrand', v: 1, body: job('other') })];
  await (worker.queue as (b: unknown, e: unknown, c: unknown) => Promise<void>)({ queue: 'al-ummah-now-dlq-qa', messages, ackAll: jest.fn(), retryAll: jest.fn() }, env, ctx);
  const ids = async (db: ReturnType<typeof createSqliteD1>) => (await listDeadLetters(db)).map((row) => row.message_id);
  expect(await ids(env.NOTIFICATIONS_DB)).toEqual(['home']);
  expect(await ids(env.NOTIFICATIONS_DB__TESTBRAND)).toEqual(['other']);
  for (const message of messages) {
    expect(message.ack).toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();
  }
});

it('a brand that spent its AI budget does not stop the other, whose limit is its own', async () => {
  const settings = (monthly: number) => {
    const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
    db.raw.exec('CREATE TABLE caption_settings (path TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL)');
    db.raw.prepare("INSERT INTO caption_settings VALUES ('monthlyBudgetUsd', ?, 'usr_admin', '2026-12-06')").run(JSON.stringify(monthly));
    return db;
  };
  const raw = {
    REPORTS_DB: createSqliteD1(REPORTS_MIGRATIONS_DIR), REPORTS_DB__TESTBRAND: createSqliteD1(REPORTS_MIGRATIONS_DIR),
    SEARCH_DB: settings(10), SEARCH_DB__TESTBRAND: settings(40),
  };
  const now = Date.parse('2026-12-06T12:00:00Z');
  const take = (tenant: string, neurons: number) => runWithTenant(tenant, async () => {
    const env = tenantEnv(raw, tenant);
    return { monthly: (await liveBudget(env, 'captions', { dailyBudgetUsd: 1 }, now)).monthlyUsd, allowed: await reserveBudget(env.REPORTS_DB, 100, neurons, now, 'captions') };
  });
  expect(await take('default', 100)).toEqual({ monthly: 10, allowed: true });
  expect(await take('testbrand', 1)).toEqual({ monthly: 40, allowed: true });
  expect(await take('default', 1)).toEqual({ monthly: 10, allowed: false });
  expect(await take('testbrand', 1)).toEqual({ monthly: 40, allowed: true });
});
