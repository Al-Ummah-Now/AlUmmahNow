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

  const later = (ms: number) => jest.setSystemTime(Date.now() + ms);

  it('are none when there has never been an answer; asked again after a short pause', async () => {
    answer({ error: 'x' }, 503);
    expect(await read()).toEqual([]);
    expect(await read()).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    later(5001);
    fetchMock.mockResolvedValueOnce(new Response('not json'));
    expect(await read()).toEqual([]);
    later(5001);
    answer({ hidden: ['creators'] });
    expect(await read()).toEqual(['creators']);
  });

  it('stay hidden through an outage, which only one page at a time waits for', async () => {
    answer({ hidden: ['creators'] });
    await read();
    later(30_001);
    let fail = (_: Error) => {};
    fetchMock.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const asking = read();
    expect(await read()).toEqual(['creators']);
    fail(new Error('timed out'));
    expect(await asking).toEqual(['creators']);
    expect(await read()).toEqual(['creators']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 3; i++) {
      later(5001);
      answer({ error: 'x' }, 503);
      expect(await read()).toEqual(['creators']);
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
    later(5001);
    answer({ hidden: [] });
    expect(await read()).toEqual([]);
  });

  it('keep the answer another first page had when this one fails', async () => {
    let fail = (_: Error) => {};
    fetchMock.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    answer({ hidden: ['creators'] });
    const failing = read();
    expect(await read()).toEqual(['creators']);
    fail(new Error('timed out'));
    expect(await failing).toEqual(['creators']);
    expect(await read()).toEqual(['creators']);
  });

  it('are none where there is no admin-api', async () => {
    delete process.env.ADMIN_API_URL;
    expect(await read()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
