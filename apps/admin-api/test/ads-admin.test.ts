/**
 * /api/ads (wiki AUN-ADS §4, §6): who may do what, a change to a campaign is a new version and never touches the old one,
 * two people can't write over each other, a link is checked before it is saved, everything is in the audit log, and nothing
 * here makes an ad visible.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AD_PLATFORMS } from '@al-ummah/shared-types';
import { describeKey } from '../src/lib/audit/feed';
import { campaignInput, IMAGE, setup, SPONSOR, withCampaign } from './ads-support';

const code = (r: { body: Record<string, any> }) => r.body.code;

describe('ads: permissions', () => {
  it('a moderator sees nothing and changes nothing; an admin does both', async () => {
    const t = await setup();
    const mona = t.as('mona', ['moderator']);
    for (const [method, path] of [['GET', '/ads'], ['GET', '/ads/campaigns'], ['POST', '/ads/sponsors'], ['PUT', '/ads/platforms/web'], ['POST', '/ads/exclusions'], ['GET', '/ads/history']]) {
      const r = await mona(method!, path!, method === 'GET' ? undefined : {});
      assert.equal(r.status, 403, `${method} ${path}`);
    }
    const state = (await t.as('amal')('GET', '/ads')).result;
    assert.equal(state.canManage, true);
    assert.equal(state.switchOn, false, 'off until someone turns it on');
    assert.ok(state.platforms.every((p: any) => !p.enabled));
    assert.deepEqual(state.platforms.map((p: any) => p.platform), [...AD_PLATFORMS]);
    assert.deepEqual(await t.audit(), []);
  });
});

describe('ads: platforms', () => {
  it('turns a platform on and off, and none whose store has not answered', async () => {
    const t = await setup();
    const amal = t.as('amal');
    const on = await amal('PUT', '/ads/platforms/web', { enabled: true });
    assert.deepEqual(on.result.platforms.filter((p: any) => p.enabled).map((p: any) => [p.platform, p.updatedBy]), [['web', 'amal']]);
    await amal('PUT', '/ads/platforms/web', { enabled: true });
    assert.equal(code(await amal('PUT', '/ads/platforms/tv', { enabled: true })), 'platform_not_open');
    assert.equal((await amal('PUT', '/ads/platforms/radio', { enabled: true })).status, 404);
    assert.equal((await amal('PUT', '/ads/platforms/web', { enabled: 'yes' })).status, 400);
    await amal('PUT', '/ads/platforms/web', { enabled: false });
    assert.deepEqual((await t.audit()).map((a) => [a.key, a.action]), [['content:ad-platform:web', 'ads.platform-on'], ['content:ad-platform:web', 'ads.platform-off']]);
  });
});

describe('ads: sponsors', () => {
  it('adds, edits, and refuses an edit of an older copy', async () => {
    const t = await setup();
    const amal = t.as('amal');
    const sponsor = (await amal('POST', '/ads/sponsors', SPONSOR)).result.sponsor;
    assert.match(sponsor.id, /^ads_[0-9a-f]{32}$/);
    const edit = { ...SPONSOR, nameEn: 'Dalw Water' };
    const edited = await t.as('bilal')('PUT', `/ads/sponsors/${sponsor.id}`, { ...edit, updatedAt: sponsor.updatedAt });
    assert.equal(edited.result.sponsor.nameEn, 'Dalw Water');
    assert.equal(code(await amal('PUT', `/ads/sponsors/${sponsor.id}`, { ...SPONSOR, updatedAt: sponsor.updatedAt })), 'version_conflict');
    const last = (await t.audit()).at(-1)!;
    assert.deepEqual([last.action, last.actor, last.details, last.previous], ['ads.sponsor-edit', 'bilal', { nameEn: 'Dalw Water' }, { nameEn: 'Dalw Water Trust' }]);
  });

  it('names each wrong field', async () => {
    const t = await setup();
    const r = await t.as('amal')('POST', '/ads/sponsors', { ...SPONSOR, nameAr: ' ', website: 'http://dalw.example', contact: 'someone' });
    assert.equal(r.status, 400);
    assert.equal(r.body.fields.website, 'not_https');
    assert.ok(r.body.fields.nameAr && r.body.fields.body, 'an unknown field is refused too');
    assert.deepEqual(await t.audit(), []);
  });

  it('is deleted only without campaigns, and comes back', async () => {
    const t = await withCampaign();
    assert.equal(code(await t.amal('DELETE', `/ads/sponsors/${t.sponsor.id}`)), 'sponsor_has_campaigns');
    assert.ok(!(await t.audit()).some((a) => a.action === 'ads.sponsor-delete'), 'a refused change leaves no entry');
    await t.amal('DELETE', `/ads/campaigns/${t.campaign.id}`);
    assert.ok((await t.amal('DELETE', `/ads/sponsors/${t.sponsor.id}`)).result.sponsor.deletedAt);
    assert.deepEqual((await t.amal('GET', '/ads/sponsors')).result.items, []);
    assert.equal((await t.amal('GET', '/ads/sponsors?deleted=1')).result.items.length, 1);
    assert.equal(code(await t.amal('POST', `/ads/campaigns/${t.campaign.id}/restore`)), 'sponsor_deleted');
    await t.amal('POST', `/ads/sponsors/${t.sponsor.id}/restore`);
    assert.equal((await t.amal('POST', `/ads/campaigns/${t.campaign.id}/restore`)).result.campaign.deletedAt, null);
  });
});

describe('ads: campaigns', () => {
  it('is a draft nobody sees until it is approved', async () => {
    const { campaign, search } = await withCampaign();
    assert.match(campaign.id, /^adk_/);
    assert.deepEqual([campaign.status, campaign.state, campaign.approvedRevision, campaign.latest.revision], ['draft', 'draft', null, 1]);
    assert.match(campaign.latest.texts.en.creativeId, /^adc_[0-9a-f]{32}$/);
    assert.ok(campaign.latest.imageUrl.startsWith('https://') && campaign.latest.imageUrl.endsWith(IMAGE));
    assert.deepEqual([campaign.latest.firstDay, campaign.latest.lastDay, campaign.latest.startsAt, campaign.latest.endsAt], ['2099-01-01', '2099-12-31', '2099-01-01T05:00:00.000Z', '2100-01-01T05:00:00.000Z']);
    assert.equal((search.raw.prepare("SELECT COUNT(*) AS n FROM ad_campaigns WHERE status = 'approved'").get() as any).n, 0);
  });

  it('an edit is a new version with new texts ids; the old one is as it was', async () => {
    const t = await withCampaign();
    const input = campaignInput(t.sponsor.id, { weight: 3, languages: ['en'], texts: { en: { headline: 'Water for all', body: null, alt: 'A stone well' } } });
    const r = await t.bilal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...input, revision: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.result.campaign.latest.revision, 2);
    assert.notEqual(r.result.campaign.latest.texts.en.creativeId, t.campaign.latest.texts.en.creativeId);
    assert.equal(r.result.campaign.latest.texts.ar, undefined);
    const headlines = t.search.raw.prepare('SELECT revision, headline FROM ad_creatives WHERE language = ? ORDER BY revision').all('en').map((x: any) => x.headline);
    assert.deepEqual(headlines, ['Clean water for 12 villages', 'Water for all']);
    assert.throws(() => t.search.raw.exec("UPDATE ad_creatives SET headline = 'x'"), /append-only/);
    assert.throws(() => t.search.raw.exec('UPDATE ad_campaign_revisions SET weight = 2'), /append-only/);
    const last = (await t.audit()).at(-1)!;
    assert.deepEqual(last.details, { version: 2, headlineEn: 'Water for all', headlineAr: null, altAr: null, languages: ['en'], weight: 3 });
    assert.equal(last.previous!.headlineEn, 'Clean water for 12 villages');
  });

  it('two people who edit the same version: the second is told, and nothing of theirs is written', async () => {
    const t = await withCampaign();
    const put = (who: typeof t.amal, weight: number) => who('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { weight }), revision: 1 });
    const both = await Promise.all([put(t.amal, 2), put(t.bilal, 3)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.equal(code(both.find((r) => r.status === 409)!), 'version_conflict');
    assert.equal(t.search.raw.prepare('SELECT * FROM ad_campaign_revisions').all().length, 2);
    assert.equal(t.search.raw.prepare('SELECT * FROM ad_creatives').all().length, 4);
    assert.equal((await t.audit()).filter((a) => a.action === 'ads.campaign-edit').length, 1);
  });

  it('saving without a change writes nothing, a new name needs no new version, a renamed sponsor does', async () => {
    const t = await withCampaign();
    const path = `/ads/campaigns/${t.campaign.id}`;
    const same = await t.amal('PUT', path, { ...campaignInput(t.sponsor.id), revision: 1 });
    assert.equal(same.result.campaign.latest.revision, 1);
    const named = await t.amal('PUT', path, { ...campaignInput(t.sponsor.id, { name: 'Wells 2099' }), revision: 1 });
    assert.deepEqual([named.result.campaign.name, named.result.campaign.latest.revision], ['Wells 2099', 1]);
    await t.amal('PUT', `/ads/sponsors/${t.sponsor.id}`, { ...SPONSOR, nameEn: 'Dalw', updatedAt: t.sponsor.updatedAt });
    assert.equal((await t.amal('GET', path)).result.campaign.latest.sponsor.nameEn, 'Dalw Water Trust', 'what was written stays');
    const again = await t.amal('PUT', path, { ...campaignInput(t.sponsor.id, { name: 'Wells 2099' }), revision: 1 });
    assert.deepEqual([again.result.campaign.latest.revision, again.result.campaign.latest.sponsor.nameEn], [2, 'Dalw']);
  });

  it('is not saved when its link is refused, and says when the page could not be seen', async () => {
    const t = await withCampaign();
    const asked = t.videos.asked.length;
    const other = await t.amal('POST', '/ads/campaigns', campaignInput(t.sponsor.id, { linkUrl: 'https://elsewhere.example/' }));
    assert.deepEqual([other.status, code(other), other.body.fields], [400, 'ad_link_refused', { linkUrl: 'other_domain' }]);
    assert.equal(t.videos.asked.length, asked, 'the address alone was enough');
    t.videos.link = { ok: false, problem: 'not_public', status: null };
    assert.deepEqual((await t.amal('POST', '/ads/campaigns', campaignInput(t.sponsor.id))).body.fields, { linkUrl: 'not_public' });
    t.videos.link = { ok: true, seen: false, finalUrl: 'https://dalw.example/wells' };
    assert.equal((await t.amal('POST', '/ads/campaigns', campaignInput(t.sponsor.id))).result.link.seen, false);
    assert.equal((await t.amal('GET', '/ads/campaigns')).result.items.length, 2);
  });

  it('needs texts in every language, a stored picture and a sponsor we work with', async () => {
    const t = await withCampaign();
    const post = (change: Record<string, unknown>) => t.amal('POST', '/ads/campaigns', campaignInput(t.sponsor.id, change));
    assert.deepEqual((await post({ texts: { en: { headline: 'a', body: null, alt: 'b' } } })).body.fields, { 'texts.ar': 'texts_missing' });
    assert.ok((await post({ imageKey: 'https://dalw.example/a.jpg' })).body.fields.imageKey);
    assert.ok((await post({ platforms: ['tv'] })).body.fields['platforms.0']);
    assert.deepEqual((await post({ sponsorId: 'ads_none' })).body.fields, { sponsorId: 'not_found' });
    t.search.raw.exec("UPDATE ad_sponsors SET refused_at = '2027-01-01', refused_by = 'x', refuse_reason = 'y'");
    assert.deepEqual((await post({})).body.fields, { sponsorId: 'refused' });
  });

  it('lists by state, in pages, whatever their number', async () => {
    const t = await withCampaign();
    const copy = t.search.raw;
    for (let i = 0; i < 60; i++) {
      const id = `adk_${String(i).padStart(32, '0')}`;
      copy.exec(`INSERT INTO ad_campaigns (id, sponsor_id, name, created_by, created_at, updated_at) SELECT '${id}', sponsor_id, 'n', 'x', '2027-01-01T00:00:00.000Z', '2027-01-01' FROM ad_campaigns LIMIT 1`);
      copy.exec(`INSERT INTO ad_campaign_revisions SELECT '${id}', 1, sponsor_id, sponsor_name_en, sponsor_name_ar, sponsor_kind, sponsor_website, NULL, NULL, link_url, image_key, surfaces, platforms, languages, starts_at, ends_at, 1, 'x', 'x' FROM ad_campaign_revisions LIMIT 1`);
    }
    const seen: string[] = [];
    let cursor = '';
    do {
      const page = (await t.amal('GET', `/ads/campaigns?limit=25&cursor=${encodeURIComponent(cursor)}`)).result;
      seen.push(...page.items.map((i: any) => i.id));
      cursor = page.next ?? '';
    } while (cursor);
    assert.equal(seen.length, 61);
    assert.equal(new Set(seen).size, 61);
    assert.equal((await t.amal('GET', '/ads/campaigns?limit=100')).result.items.length, 61);
    const live = (from: string, to: string) =>
      copy.exec(`UPDATE ad_campaigns SET status = 'approved', approved_revision = 1, starts_at = '${from}', ends_at = '${to}' WHERE id = '${t.campaign.id}'`);
    for (const [state, from, to] of [['showing', '2020', '2099'], ['scheduled', '2098', '2099'], ['ended', '2019', '2020']] as const) {
      live(`${from}-01-01T05:00:00.000Z`, `${to}-01-01T05:00:00.000Z`);
      const items = (await t.amal('GET', `/ads/campaigns?state=${state}`)).result.items;
      assert.deepEqual(items.map((i: any) => [i.id, i.state]), [[t.campaign.id, state]]);
    }
    assert.equal((await t.amal('GET', '/ads/campaigns?state=draft&limit=100')).result.items.length, 60);
    assert.equal((await t.amal('GET', '/ads/campaigns?state=none')).status, 400);
  });

  it('can\'t be deleted while it shows', async () => {
    const t = await withCampaign();
    t.search.raw.exec("UPDATE ad_campaigns SET status = 'approved', approved_revision = 1, starts_at = '2020-01-01T05:00:00.000Z', ends_at = '2099-01-01T05:00:00.000Z'");
    assert.equal(code(await t.amal('DELETE', `/ads/campaigns/${t.campaign.id}`)), 'stop_first');
  });
});

describe('ads: pictures, where ads are off, history', () => {
  it('passes a picture on to be cleaned and stored', async () => {
    const t = await setup();
    const form = new FormData();
    form.set('photo', new File(['x'], 'a.jpg', { type: 'image/jpeg' }));
    assert.equal((await t.as('amal')('POST', '/ads/images', form)).result.key, IMAGE);
    assert.equal(code(await t.as('amal')('POST', '/ads/images', new FormData())), 'no_file');
  });

  it('turns ads off for a channel by its handle, once, and on again', async () => {
    const t = await setup();
    const amal = t.as('amal');
    t.search.raw.exec(`INSERT INTO search_channels (id, payload) VALUES ('ch-1', '{"name":"Noor"}')`);
    t.search.raw.exec("INSERT INTO content_ownership (kind, id, owner_id, handle) VALUES ('channel', 'ch-1', 'u1', 'Noor')");
    assert.ok((await amal('POST', '/ads/exclusions', { type: 'channel', target: '@noor' })).body.fields.reason);
    const off = await amal('POST', '/ads/exclusions', { type: 'channel', target: '@noor', reason: 'The creator asked' });
    assert.deepEqual([off.status, off.result.exclusion.id, off.result.exclusion.title], [201, 'ch-1', 'Noor']);
    assert.equal(code(await amal('POST', '/ads/exclusions', { type: 'channel', target: 'ch-1', reason: 'again' })), 'already_excluded');
    assert.equal(code(await amal('POST', '/ads/exclusions', { type: 'video', target: 'none', reason: 'x' })), 'target_not_found');
    assert.equal((await amal('GET', '/ads/exclusions')).result.items.length, 1);
    await amal('DELETE', '/ads/exclusions/channel/ch-1');
    assert.deepEqual((await amal('GET', '/ads/exclusions')).result, { items: [], next: null });
    const log = await t.audit();
    assert.deepEqual(log.map((a) => a.action), ['ads.exclude', 'ads.include']);
    assert.deepEqual(describeKey(log[0]!.key), { area: 'ads', target: { kind: 'channel', id: 'ch-1' }, setting: null });
  });

  it('shows all changes, or those of one campaign', async () => {
    const t = await withCampaign();
    const actions = async (query: string) => (await t.amal('GET', `/ads/history${query}`)).result.entries.map((e: any) => e.action).sort();
    assert.deepEqual(await actions(''), ['ads.campaign-create', 'ads.sponsor-create']);
    assert.deepEqual(await actions(`?id=${t.campaign.id}`), ['ads.campaign-create']);
    assert.deepEqual(await actions(`?id=${t.sponsor.id}`), ['ads.sponsor-create']);
  });
});
