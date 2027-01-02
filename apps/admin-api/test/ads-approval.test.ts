/**
 * Approving, stopping and starting an ad (wiki AUN-ADS §6, §13): nobody approves their own, no check can be skipped, only the
 * version that was asked for starts, the approved one keeps showing while a newer one waits, and a stop is immediate
 * and is never undone by a request that was made before it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AD_APPROVAL_CHECKS, API_ERROR_CATALOGUE } from '@al-ummah/shared-types';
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

/** Versions are never changed: a test that moves a last day into the past takes that guard away first. */
const timePasses = (t: T) => t.search.raw.exec('DROP TRIGGER ad_campaign_revisions_no_update');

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
    assert.equal(shown.version, 1, 'the page shows the card only for this version');
    assert.deepEqual([shown.headlineEn, shown.link], ['Clean water for 12 villages', 'https://dalw.example/wells']);
    assert.ok(shown.headlineAr && shown.image && shown.sponsorAr);
    // The days as they were written, whatever zone the reader is in
    const days = view.fields.filter((f: any) => /Day$/.test(f.key)).map((f: any) => [f.label.en, f.kind, f.enumLabels[f.after].en, f.enumLabels[f.after].ar]);
    assert.deepEqual(days, [['First day', 'enum', 'January 1, 2099', '١ يناير ٢٠٩٩'], ['Last day', 'enum', 'December 31, 2099', '٣١ ديسمبر ٢٠٩٩']]);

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

  it('whoever wrote the version that starts again can\'t approve it, also when they didn\'t make the campaign', async () => {
    const t = await withCampaign();
    await edit(t, t.bilal, { weight: 2 });
    assert.equal((await approve(t.as('dina'), await proposed(t, t.amal, 2))).status, 200);
    await stop(t, t.as('dina'));
    const id = await proposed(t, t.amal, 2);
    assert.deepEqual((await approve(t.bilal, id)).body.blocks, ['wrote_ad']);
    assert.equal((await approve(t.as('dina'), id)).status, 200);
  });

  it('someone else\'s small edit doesn\'t let the maker approve their own ad', async () => {
    const t = await withCampaign();
    await edit(t, t.bilal, { weight: 2 });
    const id = await proposed(t, t.bilal, 2);
    const own = await approve(t.amal, id);
    assert.deepEqual([own.status, own.body.blocks], [403, ['wrote_ad']]);
    assert.equal((await approve(t.as('dina'), id)).status, 200);
    // Nor whoever wrote a version in between, or made the campaign, once an older one is approved
    await edit(t, t.bilal, { weight: 3 });
    await edit(t, t.as('dina'), { weight: 1 });
    // Someone who can approve it, or it would not be asked for
    await t.env.REPORTS_DB.prepare("UPDATE admin_staff SET role = 'admin' WHERE user_id = 'mona'").run();
    const next = await proposed(t, t.as('sara', ['super_admin']), 4);
    for (const who of [t.amal, t.bilal, t.as('dina')]) assert.deepEqual((await approve(who, next)).body.blocks, ['wrote_ad']);
  });

  it('whoever wrote it can withdraw it, also when someone else asked', async () => {
    const t = await withCampaign();
    const id = await proposed(t, t.bilal);
    const request = async (who: Person) => (await who('GET', `/workflows/requests/${id}`)).result;
    assert.deepEqual([(await request(t.amal)).can.withdraw, (await request(t.amal)).can.reject], [true, false]);
    assert.equal((await request(t.as('dina'))).can.withdraw, false);
    assert.deepEqual((await t.as('dina')('POST', `/workflows/requests/${id}/withdraw`, {})).body.blocks, ['not_proposer']);
    // Who wrote it but no longer manages ads; the finance list still opens the approvals pages for them
    t.search.raw.exec(`INSERT INTO support_finance_members (user_id, roles, added_by, approved_by, added_at) VALUES ('amal', '["support:payouts"]', 'x', 'y', '2027-01-01')`);
    assert.deepEqual((await t.as('amal', ['moderator'])('POST', `/workflows/requests/${id}/withdraw`, {})).body.blocks, ['not_proposer']);
    assert.equal((await t.amal('POST', `/workflows/requests/${id}/withdraw`, {})).status, 200);
    assert.equal((await campaign(t)).requestId, null);
  });

  const ruleOf = (t: T, change: Record<string, unknown>) => {
    const rule = { approvalsNeeded: 1, approvers: [{ kind: 'role', role: 'admin' }], exclusions: { subject: false, techStaff: false, owner: false, oneStepPerPerson: false }, stepUp: 'none', expiryHours: 168, notify: { email: true, extra: [] }, ...change };
    t.search.raw.prepare("INSERT INTO workflow_rules (id, action_type, scope, version, config, request_id, created_by, created_at) VALUES ('r', 'ads.campaign.approve', '', 1, ?, NULL, 'x', '2027-01-01')").run(JSON.stringify(rule));
  };

  it('a rule that names someone without the ads permission doesn\'t give it to them', async () => {
    const t = await withCampaign();
    // Not an admin, but on the finance list, so the approvals pages open for them
    t.search.raw.exec(`INSERT INTO support_finance_members (user_id, roles, added_by, approved_by, added_at) VALUES ('mona', '["support:payouts"]', 'x', 'y', '2027-01-01')`);
    ruleOf(t, { approvers: [{ kind: 'people', userIds: ['bilal'] }, { kind: 'finance' }] });
    const id = await proposed(t);
    const mona = t.as('mona', ['moderator']);
    const r = await approve(mona, id);
    assert.deepEqual([r.status, r.body.blocks], [403, ['no_ads_permission']]);
    assert.equal((await mona('POST', `/workflows/requests/${id}/reject`, { reason: 'No' })).status, 403);
    assert.deepEqual(t.search.raw.prepare('SELECT user_id FROM workflow_inbox').all().map((x: any) => x.user_id), ['bilal']);
    assert.equal((await approve(t.bilal, id)).status, 200);
  });

  it('is not asked for when nobody could approve it, so nothing stays locked', async () => {
    const refused = async (t: T, revision: number) => {
      const r = await propose(t, t.amal, revision);
      assert.deepEqual([r.status, code(r)], [409, 'nobody_can_approve']);
      assert.equal(t.search.raw.prepare('SELECT * FROM workflow_requests').all().length, 0);
      assert.equal((await campaign(t)).requestId, null);
    };
    // Two admins, and both wrote a part of it
    const two = await withCampaign();
    await two.env.REPORTS_DB.prepare("UPDATE admin_staff SET active = 0 WHERE user_id IN ('dina', 'sara')").run();
    await edit(two, two.bilal, { weight: 2 });
    await refused(two, 2);
    // What the text says to do: one of them makes a new one, the other approves it
    const made = await two.amal('POST', '/ads/campaigns', campaignInput(two.sponsor.id));
    const asked = await two.amal('POST', `/ads/campaigns/${made.result.campaign.id}/propose`, { revision: 1, reason: 'Ready' });
    assert.equal((await approve(two.bilal, asked.result.request.id)).status, 200);
    // A rule that names only people without the ads permission, or more approvers than there are
    const named = await withCampaign();
    ruleOf(named, { approvers: [{ kind: 'people', userIds: ['mona'] }] });
    await refused(named, 1);
    const many = await withCampaign();
    ruleOf(many, { approvalsNeeded: 2, approvers: [{ kind: 'people', userIds: ['bilal', 'mona'] }] });
    await refused(many, 1);
  });

  it('asks for a fresh sign-in to propose when the rule says so', async () => {
    const t = await withCampaign();
    ruleOf(t, { stepUp: 'propose_and_approve' });
    const r = await propose(t, t.as('amal', ['admin'], false));
    assert.equal(r.status, 401, JSON.stringify(r.body));
    assert.equal(t.search.raw.prepare('SELECT * FROM workflow_requests').all().length, 0);
    await proposed(t);
  });

  it('a rule saved with no approver still needs one', async () => {
    const t = await withCampaign();
    ruleOf(t, { approvalsNeeded: 0, approvers: [{ kind: 'role', role: 'admin' }] });
    const id = await proposed(t);
    assert.equal((await campaign(t)).state, 'pending');
    assert.equal((await approve(t.amal, id)).status, 403);
    // And with nobody named, it isn't asked for at all
    const none = await withCampaign();
    ruleOf(none, { approvalsNeeded: 0, approvers: [] });
    assert.equal(code(await propose(none)), 'nobody_can_approve');
    assert.equal((await campaign(none)).status, 'draft');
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

  it('refuses what was refused, stopped or changed while the link was followed', async () => {
    const t = await withCampaign();
    timePasses(t);
    const during = async (sql: string, revision = 1) => {
      t.videos.meanwhile = () => t.search.raw.exec(sql);
      return propose(t, t.amal, revision);
    };
    assert.deepEqual((await during("UPDATE ad_sponsors SET refused_at = '2027-01-01'")).body.fields, { sponsorId: 'refused' });
    t.search.raw.exec("UPDATE ad_sponsors SET refused_at = NULL");
    assert.deepEqual((await during("UPDATE ad_sponsors SET deleted_at = '2027-01-01'")).body.fields, { sponsorId: 'not_found' });
    t.search.raw.exec("UPDATE ad_sponsors SET deleted_at = NULL");
    assert.equal(code(await during("UPDATE ad_campaign_revisions SET ends_at = '2020-01-01T05:00:00.000Z', starts_at = '2019-01-01T05:00:00.000Z'")), 'dates_over');
    t.search.raw.exec("UPDATE ad_campaign_revisions SET ends_at = '2100-01-01T05:00:00.000Z'");
    await approve(t.bilal, await proposed(t));
    await edit(t, t.amal, { weight: 2 });
    assert.equal(code(await during("UPDATE ad_campaigns SET status = 'stopped', stopped_at = '2027-01-01', stopped_by = 'x', stop_reason = 'x'", 2)), 'version_conflict');
    t.search.raw.exec("UPDATE ad_campaigns SET status = 'approved', stopped_at = NULL, stopped_by = NULL, stop_reason = NULL");
    assert.equal(code(await during('UPDATE ad_campaigns SET approved_revision = 2', 2)), 'already_approved');
    assert.equal((await campaign(t)).requestId, null);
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

/** The change lands after the last check, just before the approval is written. */
async function approveWhile(t: T, id: string, change: string): Promise<Reply> {
  const { batch } = t.search;
  t.env.SEARCH_DB.batch = async (list) => {
    if (list.length >= 5) t.search.raw.exec(change);
    return batch(list);
  };
  try {
    return await approve(t.as('dina'), id);
  } finally {
    t.env.SEARCH_DB.batch = batch;
  }
}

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
    t.search.raw.exec("UPDATE ad_campaigns SET link_failures = 2, link_problem = 'unreachable', link_checked_at = '2027-01-01'");
    const id = await proposed(t, t.bilal);
    assert.deepEqual([(await campaign(t)).state, (await campaign(t)).requestId], ['stopped', id]);
    assert.match((await t.bilal('GET', `/workflows/requests/${id}`)).result.title.en, /again/);
    await approve(t.as('dina'), id);
    assert.deepEqual([(await campaign(t)).status, (await campaign(t)).stopped], ['approved', null]);
    assert.deepEqual((await campaign(t)).link, { checkedAt: null, failures: 0, problem: null });
  });

  it('closes a request made before it, which can\'t start it', async () => {
    const t = await approved();
    await edit(t, t.amal, { weight: 2 });
    const id = await proposed(t, t.amal, 2);
    const c = (await stop(t)).result.campaign;
    assert.deepEqual([c.status, c.approvedRevision, c.requestId], ['stopped', 1, null]);
    const late = await approve(t.as('dina'), id);
    assert.deepEqual([code(late), late.body.status], ['request_closed', 'stale']);
    assert.equal((await edit(t, t.amal, { weight: 3 })).status, 200);
  });

  it('closes one that was approved but failed to start', async () => {
    const t = await approved();
    await edit(t, t.amal, { weight: 2 });
    const id = await proposed(t, t.amal, 2);
    const { batch } = t.search;
    t.env.SEARCH_DB.batch = async (list) => {
      if (list.length >= 5) throw new Error('D1_ERROR: network');
      return batch(list);
    };
    assert.equal((await approve(t.as('dina'), id)).result.status, 'failed');
    t.env.SEARCH_DB.batch = batch;
    assert.equal((await stop(t)).result.campaign.requestId, null);
    assert.equal((await t.as('dina')('GET', `/workflows/requests/${id}`)).result.status, 'stale');
    assert.equal((await edit(t, t.amal, { weight: 3 })).status, 200);
  });

  it('nor one that is being approved in the same moment', async () => {
    for (const [change, status] of [
      ["UPDATE ad_campaigns SET status = 'stopped', stopped_at = '2027-01-01', stopped_by = 'x', stop_reason = 'x'", 'stopped'],
      ["UPDATE ad_sponsors SET refused_at = '2027-01-01'", 'approved'],
      ["UPDATE ad_sponsors SET deleted_at = '2027-01-01'", 'approved'],
      ["UPDATE ad_campaign_revisions SET starts_at = '2019-01-01T05:00:00.000Z', ends_at = '2020-01-01T05:00:00.000Z' WHERE revision = 2", 'approved'],
    ] as const) {
      const t = await approved();
      timePasses(t);
      await edit(t, t.amal, { weight: 2 });
      const id = await proposed(t, t.amal, 2);
      const r = await approveWhile(t, id, change);
      assert.equal(r.result.status, 'failed', JSON.stringify(r.body));
      const c = await campaign(t);
      assert.deepEqual([c.status, c.approvedRevision, c.latest.revision], [status, 1, 2], change);
    }
  });

  it('a request whose last day passes, or whose sponsor is refused, starts nothing', async () => {
    for (const change of [
      "UPDATE ad_sponsors SET refused_at = '2027-01-01'",
      "UPDATE ad_campaigns SET deleted_at = '2027-01-01'",
      "UPDATE ad_campaign_revisions SET starts_at = '2019-01-01T05:00:00.000Z', ends_at = '2020-01-01T05:00:00.000Z'",
    ]) {
      const t = await withCampaign();
      timePasses(t);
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

  it('the history doesn\'t end with a failure that was put right', async () => {
    const t = await withCampaign();
    const id = await proposed(t);
    const { batch } = t.search;
    t.env.SEARCH_DB.batch = async (list) => {
      if (list.length >= 5) throw new Error('D1_ERROR: network');
      return batch(list);
    };
    assert.equal((await approve(t.bilal, id)).result.status, 'failed');
    t.env.SEARCH_DB.batch = batch;
    assert.equal((await t.as('sara', ['super_admin'])('POST', `/workflows/requests/${id}/retry`, {})).result.status, 'applied');
    const log = (await t.audit()).filter((a) => a.key === `content:ad-campaign:${t.campaign.id}`);
    assert.deepEqual(log.slice(-3).map((a) => [a.action, a.actor]), [['ads.campaign-approved', 'bilal'], ['ads.campaign-failed', 'system'], ['ads.campaign-applied', 'sara']]);
  });

  it('every refusal of the ads routes has its own words', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const named = (source: string, pattern: RegExp) => [...source.matchAll(pattern)].map((m) => m[1]!);
    const discovery = read('../src/routers/discovery.router.ts');
    const target = discovery.slice(discovery.indexOf('export async function resolveTarget'), discovery.indexOf('interface PinRow'));
    const images = read('../../api-videos/src/lib/admin/images.ts');
    const groups = [
      named(read('../src/routers/ads.router.ts'), /HttpError\((?:400|409), '([a-z_]+)'/g),
      named(read('../src/lib/workflows/ad-actions.ts'), /WorkflowError\((?:400|409), '([a-z_]+)'/g),
      // Passed on as they are: a video or a channel that is looked up, and the picture api-videos refuses
      named(target, /HttpError\(\d+, '([a-z_]+)'/g),
      named(read('../../api-videos/src/lib/ads/image.ts'), /AdImageError\('([a-z_]+)'\)/g),
      named(images.slice(images.indexOf('export function checkImage'), images.indexOf('export async function storeImage')), /AdminError\(400, '([a-z_]+)'/g),
    ];
    for (const [i, least] of [12, 3, 2, 3, 3].entries()) assert.ok(new Set(groups[i]).size >= least, String(i));
    const codes = new Set([...groups.flat(), 'nobody_can_approve']);
    for (const name of codes) assert.ok(API_ERROR_CATALOGUE[name], name);
  });
});
