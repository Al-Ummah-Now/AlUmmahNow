/**
 * The head script that keeps a signed-out device's blocks in the cookie the server renders from, so a page
 * never paints what localStorage says was blocked. Ids are synthetic.
 */
import { decodeViewerBlocks } from '@al-ummah/shared-types';
import { GUEST_BLOCKS_SYNC_SCRIPT } from '../guest-sync-script';
import { GUEST_STORAGE_KEY } from '../store';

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

it('does nothing without blocks, or when the cookie is already there', () => {
  expect(run()).not.toHaveBeenCalled();
  localStorage.setItem(GUEST_STORAGE_KEY, JSON.stringify([{ kind: 'channel', id: 'ch-synthetic-1', blockedAt: '' }]));
  document.cookie = 'aun_vb=cch-synthetic-1; Path=/';
  expect(run()).not.toHaveBeenCalled();
  expect(document.documentElement.style.visibility).toBe('');
});
