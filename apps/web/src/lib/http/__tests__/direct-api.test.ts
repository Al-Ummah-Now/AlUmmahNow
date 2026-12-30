/** @jest-environment node */
/** Without the binding nothing changes; with it, one request's visitor never becomes another's. The rest: apps/api-videos/test/direct-api.spec.ts */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resetDirectApi, runWithDirectApi } from '../direct-api';

/** React's memory of one page: what Next shares equal reads by */
let page = new Map<unknown, unknown>();
jest.mock('react', () => ({
  ...jest.requireActual('react'),
  cache: (make: (key: unknown) => unknown) => (key: unknown) => {
    if (!page.has(key)) page.set(key, make(key));
    return page.get(key);
  },
}));
const NEXT = Symbol.for('next-patch');
/** Next's real fetch, put in place as its server does */
const startNext = () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { patchFetch } = require('next/dist/server/lib/patch-fetch') as { patchFetch(options: unknown): void };
  patchFetch({ workAsyncStorage: { getStore: () => undefined }, workUnitAsyncStorage: { getStore: () => undefined } });
};

const API_URL = 'https://api.test';
const from = (address: string) => new Request('https://www.test/', { headers: { 'cf-connecting-ip': address } });
const realFetch = globalThis.fetch;
let open: jest.Mock;

beforeEach(() => {
  resetDirectApi();
  page = new Map();
  delete (globalThis as Record<symbol, unknown>)[NEXT];
  open = jest.fn(async () => new Response('public'));
  globalThis.fetch = open as never;
});
afterAll(() => { globalThis.fetch = realFetch; });

it('changes nothing without the binding, as in local development and tests', async () => {
  const before = globalThis.fetch;
  await runWithDirectApi(from('203.0.113.1'), { API_URL }, () => fetch(`${API_URL}/api/categories`));
  expect(globalThis.fetch).toBe(before);
  expect(open).toHaveBeenCalledTimes(1);
});

it('keeps requests that run at once apart, and is off outside a request', async () => {
  const seen: string[] = [];
  const api = { fetch: async (url: string, init: RequestInit) => {
    seen.push(`${new URL(url).pathname} ${new Headers(init.headers).get('cf-connecting-ip')}`);
    return new Response('direct');
  } };
  await Promise.all(['1', '2', '3'].map((n) => runWithDirectApi(from(`203.0.113.${n}`), { API_URL, API_VIDEOS: api }, async () => {
    await new Promise((resolve) => setTimeout(resolve, 10 - Number(n)));
    await fetch(`${API_URL}/api/videos/${n}`);
  })));
  expect(seen.sort()).toEqual(['/api/videos/1 203.0.113.1', '/api/videos/2 203.0.113.2', '/api/videos/3 203.0.113.3']);
  expect(await (await fetch(`${API_URL}/api/categories`)).text()).toBe('public');
});

it('passes on an aborted call, without asking again', async () => {
  const api = { fetch: async () => { throw new DOMException('late', 'TimeoutError'); } };
  const call = runWithDirectApi(from('203.0.113.1'), { API_URL, API_VIDEOS: api }, () => fetch(`${API_URL}/api/categories`, { signal: AbortSignal.abort() }));
  await expect(call).rejects.toThrow('late');
  expect(open).not.toHaveBeenCalled();
});

it("leaves Next's fetch around it: equal reads of a page still ask once", async () => {
  const api = { fetch: jest.fn(async () => new Response('direct')) };
  const env = { API_URL, API_VIDEOS: api };
  const read = async () => (await fetch(`${API_URL}/api/channels/c1`, { headers: { a: '1' } })).text();
  // The first request of an isolate: ours is put in place, then Next starts
  await runWithDirectApi(from('203.0.113.1'), env, async () => {
    startNext();
    expect(await Promise.all([read(), read()])).toEqual(['direct', 'direct']);
    expect(await read()).toBe('direct');
  });
  expect(api.fetch).toHaveBeenCalledTimes(1);
  page = new Map(); // another page
  await runWithDirectApi(from('203.0.113.2'), env, read);
  expect(api.fetch).toHaveBeenCalledTimes(2);
  expect(open).not.toHaveBeenCalled();
});

it("stays off where Next's fetch was there first", async () => {
  startNext();
  const next = globalThis.fetch;
  const api = { fetch: jest.fn() };
  for (let i = 0; i < 2; i++) expect(await runWithDirectApi(from('203.0.113.1'), { API_URL, API_VIDEOS: api }, async () => (await fetch(`${API_URL}/api/categories`)).text())).toBe('public');
  expect(globalThis.fetch).toBe(next);
  expect(api.fetch).not.toHaveBeenCalled();
});

it('no server read uses an option the direct call would lose', () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? (entry.name === '__tests__' ? [] : files(join(dir, entry.name))) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []));
  const using = files(join(__dirname, '../../..')).filter((file) => /\b(?:next: *\{ *(?:revalidate|tags)|cf: *\{)/.test(readFileSync(file, 'utf8')));
  expect(using).toEqual([]);
});

it('is on for QA only', () => {
  const root = join(__dirname, '../../../..');
  const withBinding = readdirSync(root).filter((file) => /^wrangler.*\.jsonc$/.test(file) && readFileSync(join(root, file), 'utf8').includes('"API_VIDEOS"'));
  expect(withBinding).toEqual(['wrangler.qa.jsonc']);
});
