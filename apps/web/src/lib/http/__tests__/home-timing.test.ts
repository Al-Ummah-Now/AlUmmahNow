/** @jest-environment node */
import { markHome, timedRead, withHomeTiming } from '../home-timing';

const request = (path = '/en', agent = 'page-speed-probe') => new Request(`https://videos.example${path}`, { headers: { 'user-agent': agent, cookie: 'session=secret', 'cf-connecting-ip': '192.0.2.7' } });
const QA = { NEXTJS_ENV: 'qa' };
let log: jest.SpyInstance;
const nativeFetch = globalThis.fetch;

beforeEach(() => {
  log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => log.mockRestore());
afterAll(() => { globalThis.fetch = nativeFetch; });

it('does nothing outside QA, for anybody else and for other pages', async () => {
  const response = new Response('page');
  const run = async () => { markHome('page'); return response; };
  for (const [req, env] of [[request(), { NEXTJS_ENV: 'production' }], [request(), { NEXTJS_ENV: 'stage' }], [request(), undefined], [request('/en', 'Mozilla/5.0'), QA], [request('/en/explore'), QA]] as const) {
    expect(await withHomeTiming(req, env, run)).toBe(response);
  }
  expect(log).not.toHaveBeenCalled();
  expect(globalThis.fetch).toBe(nativeFetch);
});

it('logs the moments of a load in their order, with nothing about who asked, and hands the page on unchanged', async () => {
  globalThis.fetch = jest.fn(async () => Response.json({ ok: true })) as never;
  const response = await withHomeTiming(request(), QA, async () => {
    markHome('page');
    await timedRead('featured', async () => (await fetch('https://api.example/api/discovery/featured?surface=home')).json())();
    await fetch('https://api.example/api/me/secret-id');
    markHome('render');
    return new Response('the page', { status: 200, headers: { 'x-kept': '1' } });
  });
  expect(log).not.toHaveBeenCalled();
  expect([response.status, response.headers.get('x-kept'), await response.text()]).toEqual([200, '1', 'the page']);
  expect(log).toHaveBeenCalledTimes(1);
  const [message, line] = log.mock.calls[0];
  expect(message).toBe('[HomeTiming]');
  expect(Object.keys(JSON.parse(line).marks)).toEqual(['page', 'featured.asked', 'featured.answer', 'featured.ready', 'render', 'response', 'firstByte', 'lastByte']);
  expect(line).not.toMatch(/secret|192\.0\.2|http/);
});

it('keeps an error an error, and an answer that failed is noted too', async () => {
  await expect(withHomeTiming(request(), QA, async () => { throw new Error('down'); })).rejects.toThrow('down');
  await expect(timedRead('rails', async () => { throw new Error('late'); })()).rejects.toThrow('late');
});
