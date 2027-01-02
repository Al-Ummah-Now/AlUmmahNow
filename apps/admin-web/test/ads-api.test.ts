/** Which sponsors the campaign form offers (lib/api/ads.ts). */
import { stubModule } from './support/next-navigation-stub';
import { it } from 'node:test';
import assert from 'node:assert/strict';

const pages: Record<string, { items: { id: string; refused: object | null }[]; next: string | null }> = {
  '': { items: [{ id: 'ads_1', refused: null }, { id: 'ads_2', refused: {} }], next: 'two' },
  two: { items: [{ id: 'ads_3', refused: {} }, { id: 'ads_4', refused: null }], next: null },
};
stubModule('../../src/lib/api/request', {
  fetchAdmin: async (path: string) => pages[new URL(path, 'http://x').searchParams.get('cursor') ?? ''],
  navigateForPasskey: async () => undefined,
});

it('every page of the list, without the refused ones, except the campaign’s own sponsor', async () => {
  const { listUsableSponsors } = await import('../src/lib/api/ads');
  const ids = async (current?: string) => (await listUsableSponsors(current)).map((s) => s.id);
  assert.deepEqual(await ids(), ['ads_1', 'ads_4']);
  assert.deepEqual(await ids('ads_3'), ['ads_1', 'ads_3', 'ads_4'], 'a refused one it was written for is named, not missing');
});
