/** @jest-environment node */
import type { getHiddenGuidelinesSections } from '../hidden-sections';

jest.mock('@/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const fetchMock = jest.fn();
const answer = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
let read: typeof getHiddenGuidelinesSections;
const before = process.env.ADMIN_API_URL;

beforeEach(async () => {
  jest.resetModules();
  jest.useFakeTimers({ doNotFake: ['setTimeout', 'setImmediate', 'nextTick'] });
  fetchMock.mockReset();
  global.fetch = fetchMock as never;
  process.env.ADMIN_API_URL = 'https://admin-api.test';
  read = (await import('../hidden-sections')).getHiddenGuidelinesSections;
});
afterEach(() => {
  jest.useRealTimers();
  if (before === undefined) delete process.env.ADMIN_API_URL;
  else process.env.ADMIN_API_URL = before;
});

describe('the hidden guidelines sections', () => {
  it('come from admin-api, which is asked again after 30 seconds', async () => {
    answer({ hidden: ['reporting', 'gone', 'respect'] });
    expect(await read()).toEqual(['respect', 'reporting']);
    expect(await read()).toEqual(['respect', 'reporting']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://admin-api.test/public/community-guidelines');
    jest.setSystemTime(Date.now() + 30_001);
    answer({ hidden: [] });
    expect(await read()).toEqual([]);
  });

  it('are none when the setting cannot be read, and the next page asks again', async () => {
    answer({ error: 'x' }, 503);
    expect(await read()).toEqual([]);
    fetchMock.mockRejectedValueOnce(new Error('timed out'));
    expect(await read()).toEqual([]);
    fetchMock.mockResolvedValueOnce(new Response('not json'));
    expect(await read()).toEqual([]);
    answer({ hidden: ['creators'] });
    expect(await read()).toEqual(['creators']);
  });

  it('are none where there is no admin-api', async () => {
    delete process.env.ADMIN_API_URL;
    expect(await read()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
