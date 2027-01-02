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

describe('ads: the audit log of content', () => {
  it('shows a moderator nothing of ads, and an admin all of it', async () => {
    const t = await withCampaign();
    await t.reports.prepare("INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at) VALUES ('x', 'content:channel:ch-1', NULL, '{\"action\":\"edit\"}', 'amal', '2027-01-01')").run();
    const keys = async (who: string, role: string, query: string) => (await t.as(who, [role])('GET', `/content/audit${query}`)).result.entries.map((e: any) => e.key.split(':')[1]).sort();
    for (const query of [`?kind=ad-sponsor&id=${t.sponsor.id}`, `?kind=ad-campaign&id=${t.campaign.id}`]) {
      assert.deepEqual(await keys('mona', 'moderator', query), []);
      assert.equal((await keys('amal', 'admin', query)).length, 1);
    }
    assert.deepEqual(await keys('mona', 'moderator', ''), ['channel']);
    assert.deepEqual(await keys('mona', 'moderator', '?kind=ad-sponsor'), []);
    assert.deepEqual(await keys('amal', 'admin', ''), ['ad-campaign', 'ad-sponsor', 'channel']);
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
    await t.amal('DELETE', `/ads/campaigns/${t.campaign.id}?updatedAt=${t.campaign.updatedAt}`);
    assert.ok((await t.amal('DELETE', `/ads/sponsors/${t.sponsor.id}`)).result.sponsor.deletedAt);
    assert.deepEqual((await t.amal('GET', '/ads/sponsors')).result.items, []);
    assert.equal((await t.amal('GET', '/ads/sponsors?deleted=1')).result.items.length, 1);
    assert.equal(code(await t.amal('POST', `/ads/campaigns/${t.campaign.id}/restore`)), 'sponsor_deleted');
    await t.amal('POST', `/ads/sponsors/${t.sponsor.id}/restore`);
    assert.equal((await t.amal('POST', `/ads/campaigns/${t.campaign.id}/restore`)).result.campaign.deletedAt, null);
  });
});

describe('ads: two sponsors in one campaign', () => {
  it('the sponsor of the version people see keeps its campaign while a newer version is for another', async () => {
    const t = await withCampaign();
    t.search.raw.exec("UPDATE ad_campaigns SET status = 'approved', approved_revision = 1, starts_at = '2020-01-01T05:00:00.000Z', ends_at = '2099-01-01T05:00:00.000Z'");
    const other = (await t.amal('POST', '/ads/sponsors', { ...SPONSOR, nameEn: 'Sahab' })).result.sponsor;
    const moved = await t.amal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(other.id), updatedAt: t.campaign.updatedAt });
    assert.deepEqual([moved.result.campaign.sponsorId, moved.result.campaign.approved.sponsor.id], [other.id, t.sponsor.id]);
    for (const id of [t.sponsor.id, other.id]) {
      assert.deepEqual((await t.amal('GET', `/ads/campaigns?sponsorId=${id}`)).result.items.map((i: any) => i.id), [t.campaign.id]);
      assert.equal(code(await t.amal('DELETE', `/ads/sponsors/${id}`)), 'sponsor_has_campaigns');
    }
    t.search.raw.exec("UPDATE ad_campaigns SET deleted_at = '2027-01-01'");
    await t.amal('DELETE', `/ads/sponsors/${t.sponsor.id}`);
    assert.equal(code(await t.amal('POST', `/ads/campaigns/${t.campaign.id}/restore`)), 'sponsor_deleted');
  });
});

describe('ads: what happens while a link is followed', () => {
  const SQL = {
    sponsorDeleted: "UPDATE ad_sponsors SET deleted_at = '2027-01-01'",
    sponsorRefused: "UPDATE ad_sponsors SET refused_at = '2027-01-01', refused_by = 'x', refuse_reason = 'y'",
    sponsorChanged: "UPDATE ad_sponsors SET website = 'https://other.example', updated_at = '2098-01-01T00:00:00.000Z'",
    campaignDeleted: "UPDATE ad_campaigns SET deleted_at = '2027-01-01'",
    campaignNamed: "UPDATE ad_campaigns SET name = 'Mine', updated_at = '2098-01-01T00:00:00.000Z'",
  };
  const written = (t: Awaited<ReturnType<typeof withCampaign>>) => ['ad_campaigns', 'ad_campaign_revisions', 'ad_creatives'].map((table) => (t.search.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as any).n);

  for (const [change, expected] of [['sponsorDeleted', 'invalid_request'], ['sponsorRefused', 'invalid_request'], ['sponsorChanged', 'version_conflict']] as const) {
    it(`a new campaign is not written: ${change}`, async () => {
      const t = await withCampaign();
      t.videos.meanwhile = () => t.search.raw.exec(SQL[change]);
      assert.equal(code(await t.amal('POST', '/ads/campaigns', campaignInput(t.sponsor.id))), expected);
      assert.deepEqual(written(t), [1, 1, 2]);
      assert.equal((await t.audit()).filter((a) => a.action === 'ads.campaign-create').length, 1);
    });
  }

  for (const [change, expected] of [['sponsorDeleted', 'invalid_request'], ['sponsorChanged', 'version_conflict'], ['campaignDeleted', 'deleted'], ['campaignNamed', 'version_conflict']] as const) {
    it(`an edit is not written: ${change}`, async () => {
      const t = await withCampaign();
      t.videos.meanwhile = () => t.search.raw.exec(SQL[change]);
      assert.equal(code(await t.amal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { weight: 3 }), updatedAt: t.campaign.updatedAt })), expected);
      assert.deepEqual(written(t), [1, 1, 2]);
      assert.ok(!(await t.audit()).some((a) => a.action === 'ads.campaign-edit'));
    });
  }

  it('an edit is not written once an approval was asked for, nor is the campaign deleted', async () => {
    const t = await withCampaign();
    const columns = (t.search.raw.prepare('PRAGMA table_info(workflow_requests)').all() as any[]).filter((x) => x.notnull && x.dflt_value === null && !['id', 'open_key'].includes(x.name));
    t.videos.meanwhile = () =>
      t.search.raw.exec(`PRAGMA ignore_check_constraints = ON; INSERT INTO workflow_requests (id, open_key, ${columns.map((x) => x.name).join(', ')}) VALUES ('wfr_1', 'ads.campaign.approve:ad-campaign:${t.campaign.id}', ${columns.map(() => "'1'").join(', ')}); PRAGMA ignore_check_constraints = OFF;`);
    assert.equal(code(await t.amal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { weight: 3 }), updatedAt: t.campaign.updatedAt })), 'change_pending');
    assert.deepEqual(written(t), [1, 1, 2]);
    assert.equal(code(await t.amal('DELETE', `/ads/campaigns/${t.campaign.id}?updatedAt=${t.campaign.updatedAt}`)), 'change_pending');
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
    const r = await t.bilal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...input, updatedAt: t.campaign.updatedAt });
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

  it('a new campaign that is sent again after a lost answer is the same one, and only for who made it', async () => {
    const t = await withCampaign();
    const id = `adk_${'7'.repeat(32)}`;
    const post = (who: typeof t.amal, change: Record<string, unknown> = {}) => who('POST', '/ads/campaigns', { ...campaignInput(t.sponsor.id, change), id });
    const count = () => (t.search.raw.prepare('SELECT COUNT(*) AS n FROM ad_campaigns').get() as any).n;
    const first = await post(t.amal);
    assert.deepEqual([first.status, first.result.campaign.id, first.result.repeated], [201, id, undefined]);
    const again = await post(t.amal, { name: 'Other words' });
    assert.deepEqual([again.status, again.result.repeated, again.result.campaign.name, again.result.campaign.updatedAt], [200, true, 'Winter wells', first.result.campaign.updatedAt]);
    assert.equal(count(), 2);
    assert.equal((await t.audit()).filter((a) => a.action === 'ads.campaign-create').length, 2);
    assert.equal(code(await post(t.bilal)), 'version_conflict');
    await t.amal('PUT', `/ads/campaigns/${id}`, { ...campaignInput(t.sponsor.id, { weight: 2 }), updatedAt: first.result.campaign.updatedAt });
    assert.equal(code(await post(t.amal)), 'version_conflict', 'changed since: not a repeat');
    const other = `adk_${'8'.repeat(32)}`;
    const made = await t.amal('POST', '/ads/campaigns', { ...campaignInput(t.sponsor.id), id: other });
    assert.equal(made.status, 201);
    const renamed = await t.bilal('PUT', `/ads/campaigns/${other}`, { ...campaignInput(t.sponsor.id, { name: 'The other admin’s name' }), updatedAt: made.result.campaign.updatedAt });
    assert.deepEqual([renamed.status, renamed.result.campaign.latest.revision], [200, 1]);
    assert.equal(code(await t.amal('POST', '/ads/campaigns', { ...campaignInput(t.sponsor.id), id: other })), 'version_conflict', 'another admin named it since');
    assert.deepEqual((await t.amal('POST', '/ads/campaigns', { ...campaignInput(t.sponsor.id), id: 'adk_1' })).body.fields, { id: 'invalid_value' });
  });

  it('pressed twice at once: one campaign, and both are answered', async () => {
    const t = await withCampaign();
    const body = { ...campaignInput(t.sponsor.id), id: `adk_${'8'.repeat(32)}` };
    const both = await Promise.all([t.amal('POST', '/ads/campaigns', body), t.amal('POST', '/ads/campaigns', body)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 201]);
    assert.equal((await t.audit()).filter((a) => a.action === 'ads.campaign-create').length, 2);
  });

  it('an edit that is sent again after a lost answer is done, not a conflict', async () => {
    const t = await withCampaign();
    const put = (weight: number) => t.amal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { weight }), updatedAt: t.campaign.updatedAt });
    await put(2);
    const again = await put(2);
    assert.deepEqual([again.status, again.result.campaign.latest.revision], [200, 2]);
    assert.equal(code(await put(3)), 'version_conflict');
  });

  it('two people who edit the same version: the second is told, and nothing of theirs is written', async () => {
    const t = await withCampaign();
    const put = (who: typeof t.amal, weight: number) => who('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { weight }), updatedAt: t.campaign.updatedAt });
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
    const same = await t.amal('PUT', path, { ...campaignInput(t.sponsor.id), updatedAt: t.campaign.updatedAt });
    assert.equal(same.result.campaign.latest.revision, 1);
    const named = await t.amal('PUT', path, { ...campaignInput(t.sponsor.id, { name: 'Wells 2099' }), updatedAt: t.campaign.updatedAt });
    assert.deepEqual([named.result.campaign.name, named.result.campaign.latest.revision], ['Wells 2099', 1]);
    await t.amal('PUT', `/ads/sponsors/${t.sponsor.id}`, { ...SPONSOR, nameEn: 'Dalw', updatedAt: t.sponsor.updatedAt });
    assert.equal((await t.amal('GET', path)).result.campaign.latest.sponsor.nameEn, 'Dalw Water Trust', 'what was written stays');
    const older = await t.amal('PUT', path, { ...campaignInput(t.sponsor.id), updatedAt: t.campaign.updatedAt });
    assert.equal(code(older), 'version_conflict', 'a form opened before the new name does not put the old one back');
    const again = await t.amal('PUT', path, { ...campaignInput(t.sponsor.id, { name: 'Wells 2099' }), updatedAt: named.result.campaign.updatedAt });
    assert.deepEqual([again.result.campaign.latest.revision, again.result.campaign.latest.sponsor.nameEn], [2, 'Dalw']);
    const last = (await t.audit()).at(-1)!;
    assert.deepEqual([last.previous, last.details], [{ version: 1, sponsorNameEn: 'Dalw Water Trust' }, { version: 2, sponsorNameEn: 'Dalw' }], 'the log says what the new version is for');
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
    for (const imageKey of [`/ads/${'b2'.repeat(16)}.jpg`, `/env/dev${IMAGE}`]) assert.deepEqual((await post({ imageKey })).body.fields, { imageKey: 'not_found' }, 'never uploaded here');
    const swapped = await t.amal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { imageKey: `/ads/${'b2'.repeat(16)}.jpg` }), updatedAt: t.campaign.updatedAt });
    assert.deepEqual(swapped.body.fields, { imageKey: 'not_found' });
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

  it('is not deleted from a page opened before someone else changed it', async () => {
    const t = await withCampaign();
    const remove = (query: string) => t.amal('DELETE', `/ads/campaigns/${t.campaign.id}${query}`);
    const edited = (await t.bilal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { weight: 3 }), updatedAt: t.campaign.updatedAt })).result.campaign;
    for (const query of ['', `?updatedAt=${t.campaign.updatedAt}`]) assert.deepEqual([(await remove(query)).status, code(await remove(query))], [409, 'version_conflict']);
    assert.ok(!(await t.audit()).some((a) => a.action === 'ads.campaign-delete'));
    assert.ok((await remove(`?updatedAt=${edited.updatedAt}`)).result.campaign.deletedAt);
  });

  it('can\'t be deleted while it shows', async () => {
    const t = await withCampaign();
    t.search.raw.exec("UPDATE ad_campaigns SET status = 'approved', approved_revision = 1, starts_at = '2020-01-01T05:00:00.000Z', ends_at = '2099-01-01T05:00:00.000Z'");
    assert.equal(code(await t.amal('DELETE', `/ads/campaigns/${t.campaign.id}?updatedAt=${t.campaign.updatedAt}`)), 'stop_first');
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
    assert.deepEqual((await amal('GET', '/ads/history')).result.entries[0].target, { kind: 'channel', id: 'ch-1' });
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
    assert.deepEqual((await t.amal('GET', '/ads/history')).result.names, { [`ad-campaign:${t.campaign.id}`]: t.campaign.name, [`ad-sponsor:${t.sponsor.id}`]: t.sponsor.nameEn });
  });
});
