import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { brandOf } from '../src/brand.ts';
import { storeListings } from '../src/stores.ts';
import { testTenant } from './fixture.ts';

const PLAY = 'https://play.google.com/store/apps/details?id=net.alummahnow.app';

describe('storeListings', () => {
  it("offers Al Ummah Now's Android viewer on production, and nothing else", () => {
    assert.deepEqual(storeListings(brandOf(), 'production'), [{ app: 'viewer', store: 'googlePlay', url: { en: `${PLAY}&hl=en`, ar: `${PLAY}&hl=ar` } }]);
  });

  it('offers nothing on QA, stage, previews and local runs, or without a name', () => {
    for (const env of ['qa', 'stage', 'staging', 'preview', 'development', 'local', '', undefined]) assert.deepEqual(storeListings(brandOf(), env), [], String(env));
  });

  it('a brand that says nothing of stores, or has no such app, offers nothing', () => {
    const { brand } = testTenant();
    assert.deepEqual(storeListings(brand, 'production'), []);
    assert.deepEqual(storeListings({ ...brand, stores: { googlePlay: ['viewer'] } }, 'production'), []);
  });

  it('Studio and the App Store need only their entry', () => {
    const listings = storeListings({ ...brandOf(), stores: { googlePlay: ['studio', 'viewer'], appStore: { viewer: '1234567890' } } }, 'production');
    assert.deepEqual(listings.map((l) => [l.app, l.store]), [['viewer', 'googlePlay'], ['viewer', 'appStore'], ['studio', 'googlePlay']]);
    assert.equal(listings[1]!.url.ar, 'https://apps.apple.com/app/id1234567890?l=ar');
    assert.match(listings[2]!.url.en, /id=net\.alummahnow\.studio&hl=en$/);
  });
});
