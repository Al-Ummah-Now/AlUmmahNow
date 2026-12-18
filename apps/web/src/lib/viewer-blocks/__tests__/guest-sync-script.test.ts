/**
 * The head script that keeps a signed-out device's blocks in the cookie the server renders from, so a page
 * never paints what localStorage says was blocked. Ids are synthetic.
 */
import { decodeViewerBlocks } from '@al-ummah/shared-types';
import { GUEST_BLOCKS_SYNC_SCRIPT } from '../guest-sync-script';
import { GUEST_STORAGE_KEY } from '../store';
import { GUEST_COOKIE_MIRROR_KEY } from '../cookie';

function clearCookies() {
  for (const c of document.cookie.split('; ')) {
    const name = c.split('=')[0];
    if (name) document.cookie = `${name}=; Path=/; Max-Age=0`;
  }
}

function run(): jest.Mock {
  const reload = jest.fn();
  new Function('location', GUEST_BLOCKS_SYNC_SCRIPT)({ protocol: 'http:', reload });
  return reload;
}

beforeEach(() => {
  clearCookies();
  localStorage.clear();
  document.documentElement.style.visibility = '';
});

it('writes the cookie from localStorage, hides the page and reloads once', () => {
  localStorage.setItem(GUEST_STORAGE_KEY, JSON.stringify([
    { kind: 'channel', id: 'ch-synthetic-1', blockedAt: '2026-12-15T00:00:00.000Z' },
    { kind: 'user', id: 'u-synthetic-2', blockedAt: '2026-12-15T00:00:00.000Z' },
    { kind: 'channel', id: 'bad id!', blockedAt: '' },
  ]));
  const reload = run();
  const value = document.cookie.split('; ').find((c) => c.startsWith('aun_vb='))!.slice('aun_vb='.length);
  expect(decodeViewerBlocks(value)).toEqual([{ kind: 'channel', id: 'ch-synthetic-1' }, { kind: 'user', id: 'u-synthetic-2' }]);
  expect(document.documentElement.style.visibility).toBe('hidden');
  expect(reload).toHaveBeenCalledTimes(1);
  expect(run()).not.toHaveBeenCalled();
});

const cookieValue = () => document.cookie.split('; ').find((c) => c.startsWith('aun_vb='))?.slice('aun_vb='.length) ?? null;
const ONE = JSON.stringify([{ kind: 'channel', id: 'ch-synthetic-1', blockedAt: '' }]);

it('never reloads a visitor with no blocks, with or without a cookie', () => {
  expect(run()).not.toHaveBeenCalled();
  localStorage.setItem(GUEST_STORAGE_KEY, '[]');
  expect(run()).not.toHaveBeenCalled();
  document.cookie = 'aun_vb=cch-old; Path=/';
  localStorage.setItem(GUEST_COOKIE_MIRROR_KEY, 'cch-other');
  expect(run()).not.toHaveBeenCalled();
  localStorage.setItem(GUEST_STORAGE_KEY, 'not json');
  expect(run()).not.toHaveBeenCalled();
  expect(document.documentElement.style.visibility).toBe('');
});

it('does nothing when the cookie is in step with what the site last wrote', () => {
  localStorage.setItem(GUEST_STORAGE_KEY, ONE);
  document.cookie = 'aun_vb=Cpacked; Path=/';
  localStorage.setItem(GUEST_COOKIE_MIRROR_KEY, 'Cpacked');
  expect(run()).not.toHaveBeenCalled();
  expect(cookieValue()).toBe('Cpacked');
});

it('a cookie from before the mirror existed is taken as in step, and recorded', () => {
  localStorage.setItem(GUEST_STORAGE_KEY, ONE);
  document.cookie = 'aun_vb=Cpacked; Path=/';
  expect(run()).not.toHaveBeenCalled();
  expect(localStorage.getItem(GUEST_COOKIE_MIRROR_KEY)).toBe('Cpacked');
});

it('a stale cookie (changed outside the site) is rewritten from localStorage, with one reload', () => {
  localStorage.setItem(GUEST_STORAGE_KEY, ONE);
  document.cookie = 'aun_vb=cch-someone-else; Path=/';
  localStorage.setItem(GUEST_COOKIE_MIRROR_KEY, 'Cpacked');
  expect(run()).toHaveBeenCalledTimes(1);
  expect(cookieValue()).toBe('cch-synthetic-1');
  expect(localStorage.getItem(GUEST_COOKIE_MIRROR_KEY)).toBe('cch-synthetic-1');
  // The next load is in step: no second reload
  document.documentElement.style.visibility = '';
  expect(run()).not.toHaveBeenCalled();
});

it('never reloads when cookies are blocked (it could not fix the render, and must not loop)', () => {
  localStorage.setItem(GUEST_STORAGE_KEY, ONE);
  const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
  Object.defineProperty(document, 'cookie', { configurable: true, get: () => '', set: () => undefined });
  try {
    expect(run()).not.toHaveBeenCalled();
    expect(document.documentElement.style.visibility).toBe('');
  } finally {
    Object.defineProperty(document, 'cookie', desc);
    delete (document as unknown as Record<string, unknown>).cookie;
  }
});
