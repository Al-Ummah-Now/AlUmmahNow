/** The Ads page's routes (docs/features/ads.md): save is on, one plain reason when it is refused, and every change is audited. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adForm, ID, IMAGE, setup, VIDEO, withAd } from './ads-support';

const id = (n: number) => `adc_${String(n).padStart(32, '0')}`;
const over = (t: { search: any }) => t.search.raw.exec("UPDATE ads SET starts_at = '2020-01-01T05:00:00.000Z', ends_at = '2020-01-03T05:00:00.000Z'");

describe('ads: the list', () => {
  it('needs ads:read, and ads:manage to change', async () => {
    const t = await withAd();
    const mona = t.as('mona', ['moderator']);
    for (const [method, path, json] of [['GET', '/ads'], ['POST', '/ads', adForm()], ['PUT', `/ads/${ID}`, adForm()], ['POST', `/ads/${ID}/on`, { on: false }], ['DELETE', `/ads/${ID}`], ['GET', '/ads/exclusions/video/v1'], ['PUT', '/ads/exclusions/video/v1', { excluded: true }]] as const) {
      assert.equal((await mona(method, path, json)).status, 403, `${method} ${path}`);
    }
    assert.equal((await t.amal('GET', '/ads')).status, 200);
  });

  it('is by position, then priority, then the newest', async () => {
    const t = await setup();
    const amal = t.as('amal');
    for (const [n, surfaces, priority] of [[1, ['watch'], 'high'], [2, ['home'], 'low'], [3, ['home', 'watch'], 'high'], [4, ['home'], 'high'], [5, ['watch'], 'low']] as const) {
      assert.equal((await amal('POST', '/ads', adForm({ id: id(n), surfaces, priority }))).status, 201);
    }
    assert.deepEqual((await amal('GET', '/ads')).result.ads.map((a: any) => a.id), [4, 2, 3, 1, 5].map(id));
  });
});

describe('ads: saving', () => {
  it('a new ad is on at once, with the name the link gives it', async () => {
    const t = await withAd();
    const [ad] = (await t.amal('GET', '/ads')).result.ads;
    assert.deepEqual({ ...ad, media: null }, { id: ID, on: true, media: null, name: 'dalw.example', link: 'https://dalw.example/wells', surfaces: ['home', 'watch'], firstDay: '2099-01-01', lastDay: '2099-12-31', priority: 'normal', shown: 0, opened: 0 });
    assert.ok(ad.media.image.endsWith(IMAGE) && ad.media.video === null);
    const [entry, ...rest] = await t.audit();
    assert.deepEqual([entry!.key, entry!.actor, entry!.action, entry!.details!.name, entry!.details!.priority, rest.length], [`content:ad-item:${ID}`, 'amal', 'ads.create', 'dalw.example', 'normal', 0]);
  });

  it('without days it starts now and runs until it is turned off', async () => {
    const t = await withAd({ firstDay: null, lastDay: null });
    assert.deepEqual([t.ad.firstDay, t.ad.lastDay, t.ad.on], [null, null, true]);
  });

  it('a video is stored with its still', async () => {
    const t = await setup();
    const made = await t.as('amal')('POST', '/ads', adForm({}, 'video'));
    assert.ok(made.result.ad.media.image.endsWith(IMAGE) && made.result.ad.media.video.endsWith(VIDEO));
  });

  it('an edit keeps the media, turns the ad on, and notes only what changed', async () => {
    const t = await withAd();
    await t.amal('POST', `/ads/${ID}/on`, { on: false });
    t.videos.asked.length = 0;
    const saved = await t.amal('PUT', `/ads/${ID}`, adForm({ priority: 'high' }, null));
    assert.deepEqual([saved.status, saved.result.ad.on, saved.result.ad.priority, saved.result.ad.media], [200, true, 'high', t.ad.media]);
    assert.deepEqual(t.videos.asked, ['/internal/admin/ads/link-check']);
    const last = (await t.audit()).at(-1)!;
    assert.deepEqual([last.action, last.details, last.previous], ['ads.edit', { name: 'dalw.example', priority: 'high', enabled: true }, { priority: 'normal', enabled: false }]);
    // The same again: nothing to note
    const before = (await t.audit()).length;
    assert.equal((await t.amal('PUT', `/ads/${ID}`, adForm({ priority: 'high' }, null))).status, 200);
    assert.equal((await t.audit()).length, before);
  });

  it('a new ad that is sent twice is one ad; one that is gone is not made again', async () => {
    const t = await withAd();
    assert.equal((await t.amal('POST', '/ads', adForm())).status, 201);
    assert.equal((await t.amal('GET', '/ads')).result.ads.length, 1);
    assert.equal((await t.amal('PUT', `/ads/${id(9)}`, adForm())).status, 404);
  });

  it('what someone else did while the link was looked at stays, and nothing is noted', async () => {
    const did: [string, (t: Awaited<ReturnType<typeof withAd>>) => Promise<unknown>, string, (string | boolean)[][]][] = [
      ['deleted', (t) => t.amal('DELETE', `/ads/${ID}`), 'ads.delete', []],
      ['turned off', (t) => t.amal('POST', `/ads/${ID}/on`, { on: false }), 'ads.turn-off', [[false, 'normal']]],
      ['saved', (t) => t.amal('PUT', `/ads/${ID}`, adForm({ priority: 'low' }, null)), 'ads.edit', [[true, 'low']]],
    ];
    for (const [name, act, noted, left] of did) {
      const t = await withAd();
      await new Promise((done) => setTimeout(done, 2));
      t.videos.meanwhile = () => act(t);
      const late = await t.amal('PUT', `/ads/${ID}`, adForm({ priority: 'high' }, null));
      assert.deepEqual([late.status, late.body.code], [409, 'version_conflict'], name);
      assert.deepEqual((await t.amal('GET', '/ads')).result.ads.map((a: any) => [a.on, a.priority]), left, name);
      assert.deepEqual((await t.audit()).map((a) => a.action), ['ads.create', noted], name);
    }
    const t = await withAd();
    await t.amal('POST', `/ads/${ID}/on`, { on: false });
    t.videos.meanwhile = () => t.amal('DELETE', `/ads/${ID}`);
    assert.equal((await t.amal('POST', `/ads/${ID}/on`, { on: true })).status, 409);
  });

  it('the same new ad sent twice at once is made once', async () => {
    const t = await setup();
    const amal = t.as('amal');
    t.videos.meanwhile = () => amal('POST', '/ads', adForm());
    assert.equal((await amal('POST', '/ads', adForm())).status, 409);
    assert.deepEqual([(await amal('GET', '/ads')).result.ads.length, (await t.audit()).length], [1, 1]);
  });

  it('says which field is wrong, and keeps nothing', async () => {
    const t = await setup();
    const amal = t.as('amal');
    const fieldsOf = async (form: FormData) => {
      const { status, body } = await amal('POST', '/ads', form);
      assert.equal(status, 400, JSON.stringify(body));
      return body.fields;
    };
    assert.deepEqual(await fieldsOf(adForm({}, null)), { media: 'required' });
    assert.deepEqual(Object.keys(await fieldsOf(adForm({ link: 'http://dalw.example', surfaces: [] }))).sort(), ['link', 'surfaces']);
    assert.deepEqual(await fieldsOf(adForm({ firstDay: '2020-01-01', lastDay: '2020-01-02' })), { lastDay: 'dates_over' });
    t.videos.link = { ok: false, problem: 'not_found' } as never;
    assert.deepEqual(await fieldsOf(adForm()), { link: 'not_found' });
    t.videos.link = { ok: true, name: 'dalw.example' };
    assert.equal((await amal('POST', '/ads', new FormData())).status, 400);
    t.videos.refuseMedia = { status: 400, code: 'video_long' };
    const refused = await amal('POST', '/ads', adForm({}, 'video'));
    assert.deepEqual([refused.status, refused.body.code], [400, 'video_long']);
    assert.deepEqual([(await amal('GET', '/ads')).result.ads, await t.audit()], [[], []]);
  });

  it('a change that fails leaves no audit entry', async () => {
    const t = await withAd();
    t.search.raw.exec("CREATE TRIGGER no BEFORE UPDATE ON ads BEGIN SELECT RAISE(ABORT, 'down'); END");
    assert.equal((await t.amal('PUT', `/ads/${ID}`, adForm({ priority: 'low' }))).status, 500);
    assert.equal((await t.amal('POST', `/ads/${ID}/on`, { on: false })).status, 500);
    assert.equal((await t.audit()).length, 1);
  });
});

describe('ads: the switch and delete', () => {
  it('turns off and on, noted once each', async () => {
    const t = await withAd();
    for (const on of [false, false, true, true]) assert.equal((await t.amal('POST', `/ads/${ID}/on`, { on })).result.ad.on, on);
    assert.deepEqual((await t.audit()).map((a) => a.action), ['ads.create', 'ads.turn-off', 'ads.turn-on']);
    assert.equal((await t.amal('POST', `/ads/${ID}/on`, {})).status, 400);
    assert.equal((await t.amal('POST', `/ads/${id(9)}/on`, { on: true })).status, 404);
  });

  it('is not turned on with a link that fails, or after its last day; off always works', async () => {
    const t = await withAd();
    t.videos.link = { ok: false, problem: 'not_found' } as never;
    assert.equal((await t.amal('POST', `/ads/${ID}/on`, { on: false })).status, 200);
    assert.deepEqual((await t.amal('POST', `/ads/${ID}/on`, { on: true })).body.fields, { link: 'not_found' });
    t.videos.link = { ok: true, name: 'dalw.example' };
    over(t);
    assert.deepEqual((await t.amal('POST', `/ads/${ID}/on`, { on: true })).body.fields, { lastDay: 'dates_over' });
  });

  it('deletes the ad and its counts', async () => {
    const t = await withAd();
    t.search.raw.exec(`INSERT INTO ad_daily_totals (ad_id, day, shown) VALUES ('${ID}', '2027-01-01', 5)`);
    assert.equal((await t.amal('DELETE', `/ads/${ID}`)).status, 200);
    assert.deepEqual([(await t.amal('GET', '/ads')).result.ads, t.search.raw.prepare('SELECT * FROM ad_daily_totals').all()], [[], []]);
    assert.equal((await t.audit()).at(-1)!.action, 'ads.delete');
    assert.equal((await t.amal('DELETE', `/ads/${ID}`)).status, 404);
  });
});

it('a video or channel without ads: one switch, noted when it changes', async () => {
  const t = await setup();
  const amal = t.as('amal');
  const excluded = async () => (await amal('GET', '/ads/exclusions/channel/c1')).result.excluded;
  assert.equal(await excluded(), false);
  for (const on of [true, true]) assert.equal((await amal('PUT', '/ads/exclusions/channel/c1', { excluded: on })).result.excluded, on);
  assert.equal(await excluded(), true);
  await amal('PUT', '/ads/exclusions/channel/c1', { excluded: false });
  assert.equal(await excluded(), false);
  assert.deepEqual((await t.audit()).map((a) => [a.key, a.action]), [['content:ad-exclusion:channel:c1', 'ads.exclude'], ['content:ad-exclusion:channel:c1', 'ads.include']]);
  assert.equal((await amal('GET', '/ads/exclusions/post/p1')).status, 404);
  assert.equal((await amal('PUT', '/ads/exclusions/video/v1', {})).status, 400);
});

it('the audit log of ads is for who may see ads', async () => {
  const t = await withAd();
  const entries = async (who: ReturnType<typeof t.as>) => (await who('GET', `/content/audit?kind=ad-item&id=${ID}`)).result.entries.length;
  assert.deepEqual([await entries(t.amal), await entries(t.as('mona', ['moderator']))], [1, 0]);
});
