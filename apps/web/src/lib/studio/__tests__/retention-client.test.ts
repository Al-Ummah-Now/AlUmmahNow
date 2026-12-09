/**
 * Studio's restore-window copy comes from the admin setting (#1432): GET /api/retention once a
 * minute, the 30-day default until it answers or when it can't be used.
 */
import { loadRestoreDays, resetRestoreDays } from '../retention-client';

jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

const answer = (body: unknown, ok = true) =>
  jest.fn().mockResolvedValue({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as typeof fetch;

beforeEach(() => resetRestoreDays());

describe('loadRestoreDays', () => {
  it('uses the admin-set window', async () => {
    const fetchImpl = answer({ success: true, result: { softDeleteDays: 45 } });
    await expect(loadRestoreDays(fetchImpl, 1_000)).resolves.toBe(45);
    expect(fetchImpl).toHaveBeenCalledWith('https://api.test/api/retention');
  });

  it('keeps 30 days when the answer fails, is out of range or the request throws', async () => {
    await expect(loadRestoreDays(answer({}, false), 1_000)).resolves.toBe(30);
    resetRestoreDays();
    await expect(loadRestoreDays(answer({ result: { softDeleteDays: 400 } }), 1_000)).resolves.toBe(30);
    resetRestoreDays();
    await expect(loadRestoreDays(jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch, 1_000)).resolves.toBe(30);
  });

  it('asks again only after a minute', async () => {
    const fetchImpl = answer({ result: { softDeleteDays: 14 } });
    await loadRestoreDays(fetchImpl, 1_000);
    await loadRestoreDays(fetchImpl, 50_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await loadRestoreDays(fetchImpl, 62_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
