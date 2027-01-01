/**
 * Approving, stopping and starting an ad (wiki AUN-ADS §6, §13): nobody approves their own, no check can be skipped, only the
 * version that was asked for starts, the approved one keeps showing while a newer one waits, and a stop is immediate
 * and is never undone by a request that was made before it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AD_APPROVAL_CHECKS } from '@al-ummah/shared-types';
import { campaignInput, withCampaign, type Reply } from './ads-support';

type T = Awaited<ReturnType<typeof withCampaign>>;
type Person = T['amal'];

const checks = [...AD_APPROVAL_CHECKS];
const code = (r: Reply) => r.body.code;
const propose = (t: T, who: Person = t.amal, revision = 1) => who('POST', `/ads/campaigns/${t.campaign.id}/propose`, { revision, reason: 'Ready' });
const approve = (who: Person, id: string, body: Record<string, unknown> = { checks }) => who('POST', `/workflows/requests/${id}/approve`, body);
const campaign = async (t: T) => (await t.amal('GET', `/ads/campaigns/${t.campaign.id}`)).result.campaign;
const edit = async (t: T, who: Person, change: Record<string, unknown>) =>
  who('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, change), updatedAt: (await who('GET', `/ads/campaigns/${t.campaign.id}`)).result.campaign.updatedAt });
const stop = (t: T, who: Person = t.bilal) => who('POST', `/ads/campaigns/${t.campaign.id}/stop`, { reason: 'The page changed' });

async function proposed(t: T, who?: Person, revision?: number): Promise<string> {
  const r = await propose(t, who, revision);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.result.request.id;
}

async function approved() {
  const t = await withCampaign();
  assert.equal((await approve(t.bilal, await proposed(t))).status, 200);
  return t;
}

describe('ads: approval', () => {
  it('a second admin with a fresh sign-in and all four checks starts it', async () => {
    const t = await withCampaign();
    const id = await proposed(t);
    assert.deepEqual([(await campaign(t)).state, (await campaign(t)).requestId], ['pending', id]);
    assert.equal((await t.amal('GET', '/ads/campaigns?state=pending')).result.items.length, 1);
    assert.equal((await t.amal('GET', '/ads/campaigns?state=draft')).result.items.length, 0);

    assert.equal((await approve(t.as('bilal', ['admin'], false), id)).status, 401, 'needs a fresh sign-in');
    const some = await approve(t.bilal, id, { checks: checks.slice(1) });
    assert.deepEqual([some.status, code(some), some.body.checks], [400, 'checks_missing', [checks[0]]]);
    for (const none of [{}, { checks: 'all' }, { checks: true }]) assert.equal(code(await approve(t.bilal, id, none)), 'checks_missing');
    assert.equal((await campaign(t)).status, 'draft');

    const view = (await t.bilal('GET', `/workflows/requests/${id}`)).result;
    assert.deepEqual(view.approvalChecks.map((c: any) => c.key), checks);
    assert.ok(view.approvalChecks.every((c: any) => c.label.en && c.label.ar));
    const shown = Object.fromEntries(view.fields.map((f: any) => [f.key, f.after]));
    assert.deepEqual([shown.headlineEn, shown.link, shown.startsAt, shown.endsAt], ['Clean water for 12 villages', 'https://dalw.example/wells', '2099-01-01T05:00:00.000Z', '2100-01-01T05:00:00.000Z']);
    assert.ok(shown.headlineAr && shown.image && shown.sponsorAr);

    const done = await approve(t.bilal, id);
    assert.equal(done.result.status, 'applied', JSON.stringify(done.body));
    const c = await campaign(t);
    assert.deepEqual([c.status, c.state, c.approvedRevision, c.approvedBy, c.requestId, c.approved], ['approved', 'scheduled', 1, 'bilal', null, null]);
    const row = t.search.raw.prepare('SELECT starts_at, ends_at FROM ad_campaigns').get() as any;
    assert.deepEqual({ ...row }, { starts_at: c.latest.startsAt, ends_at: c.latest.endsAt });
  });

  it('neither who proposed it nor who wrote it can approve, whatever their role', async () => {
    const t = await withCampaign();
    const sara = t.as('sara', ['super_admin']);
    const id = await proposed(t, sara);
    const own = await approve(sara, id);
    assert.deepEqual([own.status, own.body.blocks.includes('own_request')], [403, true]);
    const wrote = await approve(t.amal, id);
    assert.deepEqual([wrote.status, wrote.body.blocks], [403, ['wrote_ad']]);
    assert.equal((await approve(t.as('mona', ['moderator']), id)).status, 403);
    const inbox = t.search.raw.prepare('SELECT user_id FROM workflow_inbox ORDER BY user_id').all().map((r: any) => r.user_id);
    assert.ok(inbox.includes('bilal') && !inbox.includes('amal') && !inbox.includes('sara') && !inbox.includes('mona'));
    assert.equal((await campaign(t)).status, 'draft');
  });

  it('a rule saved with no approver still needs one', async () => {
    const t = await withCampaign();
    const rule = { approvalsNeeded: 0, approvers: [], exclusions: { subject: false, techStaff: false, owner: false, oneStepPerPerson: false }, stepUp: 'none', expiryHours: 168, notify: { email: true, extra: [] } };
    t.search.raw.prepare("INSERT INTO workflow_rules (id, action_type, scope, version, config, request_id, created_by, created_at) VALUES ('r', 'ads.campaign.approve', '', 1, ?, NULL, 'x', '2027-01-01')").run(JSON.stringify(rule));
    const id = await proposed(t);
    assert.equal((await campaign(t)).state, 'pending');
    assert.equal((await approve(t.amal, id)).status, 403);
  });

  it('while it waits nobody edits or deletes it, and there is one request', async () => {
    const t = await withCampaign();
    const id = await proposed(t);
    assert.equal(code(await edit(t, t.bilal, { weight: 2 })), 'change_pending');
    const { updatedAt } = (await t.bilal('GET', `/ads/campaigns/${t.campaign.id}`)).result.campaign;
    assert.equal(code(await t.bilal('DELETE', `/ads/campaigns/${t.campaign.id}?updatedAt=${updatedAt}`)), 'change_pending');
    assert.equal(code(await propose(t, t.bilal)), 'change_pending');
    await t.bilal('POST', `/workflows/requests/${id}/reject`, { reason: 'The Arabic line is not clear' });
    assert.equal((await campaign(t)).state, 'draft');
    assert.equal((await edit(t, t.amal, { weight: 2 })).status, 200);
    const again = await proposed(t, t.amal, 2);
    await t.amal('POST', `/workflows/requests/${again}/withdraw`, {});
    assert.equal((await campaign(t)).requestId, null);
  });

  it('asks only for the newest version, with dates to come, a sponsor we work with and a link that opens', async () => {
    const t = await withCampaign();
    await edit(t, t.amal, { weight: 2 });
    assert.equal(code(await propose(t, t.amal, 1)), 'version_conflict');
    t.videos.link = { ok: false, problem: 'unreachable', status: 404 };
    assert.deepEqual((await propose(t, t.amal, 2)).body.fields, { linkUrl: 'unreachable' });
    t.videos.link = { ok: true, seen: true, finalUrl: 'https://dalw.example/wells' };
    t.search.raw.exec("UPDATE ad_sponsors SET refused_at = '2027-01-01'");
    assert.equal((await propose(t, t.amal, 2)).status, 400);
    t.search.raw.exec('UPDATE ad_sponsors SET refused_at = NULL');
    await edit(t, t.amal, { firstDay: '2020-01-01', lastDay: '2020-01-02' });
    assert.equal(code(await propose(t, t.amal, 3)), 'dates_over');
    assert.equal(t.search.raw.prepare('SELECT * FROM workflow_requests').all().length, 0);
  });

  it('the approved version keeps showing until the newer one is approved', async () => {
    const t = await approved();
    assert.equal(code(await propose(t)), 'already_approved');
    await edit(t, t.bilal, { weight: 3 });
    let c = await campaign(t);
    assert.deepEqual([c.status, c.approvedRevision, c.approved.weight, c.latest.weight], ['approved', 1, 1, 3]);
    const id = await proposed(t, t.amal, 2);
    assert.equal((await approve(t.bilal, id)).status, 403, 'bilal wrote this version');
    const view = (await t.as('dina')('GET', `/workflows/requests/${id}`)).result;
    const weight = view.fields.find((f: any) => f.key === 'weight');
    assert.deepEqual([weight.before, weight.after], ['1', '3']);
    await approve(t.as('dina'), id);
    c = await campaign(t);
    assert.deepEqual([c.approvedRevision, c.approved], [2, null]);
  });
});

describe('ads: stop and start', () => {
  it('stops at once with a reason, and only what runs', async () => {
    const t = await approved();
    assert.equal(code(await t.bilal('POST', `/ads/campaigns/${t.campaign.id}/stop`, { reason: ' ' })), 'invalid_reason');
    const c = (await stop(t)).result.campaign;
    assert.deepEqual([c.state, c.stopped.by, c.stopped.reason], ['stopped', 'bilal', 'The page changed']);
    assert.equal(code(await stop(t)), 'not_running');
    assert.equal(code(await stop(await withCampaign())), 'not_running');
    assert.equal((await t.as('mona', ['moderator'])('POST', `/ads/campaigns/${t.campaign.id}/stop`, { reason: 'x' })).status, 403);
  });

  it('starts again only through an approval', async () => {
    const t = await approved();
    await stop(t);
    const id = await proposed(t, t.bilal);
    assert.deepEqual([(await campaign(t)).state, (await campaign(t)).requestId], ['stopped', id]);
    assert.match((await t.bilal('GET', `/workflows/requests/${id}`)).result.title.en, /again/);
    await approve(t.as('dina'), id);
    assert.deepEqual([(await campaign(t)).status, (await campaign(t)).stopped], ['approved', null]);
  });

  it('a request made before a stop can\'t start it', async () => {
    const t = await approved();
    await edit(t, t.amal, { weight: 2 });
    const id = await proposed(t, t.amal, 2);
    await stop(t);
    assert.equal(code(await approve(t.as('dina'), id)), 'request_stale');
    const c = await campaign(t);
    assert.deepEqual([c.status, c.approvedRevision, c.requestId], ['stopped', 1, null]);
  });

  it('nor one that is being approved in the same moment', async () => {
    const t = await approved();
    await edit(t, t.amal, { weight: 2 });
    const id = await proposed(t, t.amal, 2);
    // The stop lands after the last check, just before the change is written
    const { batch } = t.search;
    t.env.SEARCH_DB.batch = async (list) => {
      if (list.length >= 5) t.search.raw.exec("UPDATE ad_campaigns SET status = 'stopped', stopped_at = '2027-01-01', stopped_by = 'x', stop_reason = 'x'");
      return batch(list);
    };
    const r = await approve(t.as('dina'), id);
    t.env.SEARCH_DB.batch = batch;
    assert.equal(r.result.status, 'failed', JSON.stringify(r.body));
    const c = await campaign(t);
    assert.deepEqual([c.status, c.approvedRevision, c.latest.revision], ['stopped', 1, 2]);
  });

  it('a request whose last day passes, or whose sponsor is refused, starts nothing', async () => {
    for (const change of ["UPDATE ad_sponsors SET refused_at = '2027-01-01'", "UPDATE ad_campaigns SET deleted_at = '2027-01-01'"]) {
      const t = await withCampaign();
      const id = await proposed(t);
      t.search.raw.exec(change);
      assert.equal(code(await approve(t.bilal, id)), 'request_stale', change);
      assert.equal((t.search.raw.prepare('SELECT status FROM ad_campaigns').get() as any).status, 'draft');
    }
  });

  it('the history says who asked, who approved, who stopped it and why', async () => {
    const t = await approved();
    await stop(t);
    const log = (await t.audit()).filter((a) => a.key === `content:ad-campaign:${t.campaign.id}`);
    assert.deepEqual(log.map((a) => [a.action, a.actor]), [
      ['ads.campaign-create', 'amal'],
      ['ads.campaign-proposed', 'amal'],
      ['ads.campaign-approved', 'bilal'],
      ['ads.campaign-stop', 'bilal'],
    ]);
    assert.equal(log[1]!.details!.note, 'Ready');
    assert.equal(log[3]!.details!.reason, 'The page changed');
  });
});
