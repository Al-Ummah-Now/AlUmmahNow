/** Reports of our own ads (wiki AUN-ADS §7, migration 0080): how they are taken, what they alert, and what a decision does. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { AD_APPROVAL_CHECKS, AD_REPORT_REASONS, forgetFeatureSwitches, readAdReport, writeFeatureSwitch } from '@al-ummah/shared-types';
import { publicAdsRoute, publicFeatures } from '../src/lib/public-features';
import { guestReportSubmit, parseGuestReport } from '../src/endpoints/moderation/GuestReportSubmit';
import { AD_REPORTS_ALERT, adForReport } from '../src/lib/ads/reports';
import { decide, DecisionError } from '../src/lib/moderation/reportDecision';
import { setReportReview } from '../src/lib/moderation/reportReview';
import { campaignInput, SPONSOR, withCampaign } from './ads-support';

type Json = Record<string, any>;
const AD_ID = `adc_${'0a'.repeat(16)}`;
const body = (over: Json = {}) => ({ entityType: 'ad', entityId: AD_ID, reason: 'misleading', surface: 'home', details: '', website: '', ...over });

/** An approved campaign, the guest path, and every alert that was sent. */
async function running() {
  const t = await withCampaign();
  const errors: Json[] = [];
  const env = { ...t.env, ERRORS_QUEUE: { send: async (m: Json) => void errors.push(m) }, queue: { send: async () => undefined } } as Json;
  const switchAds = async (enabled: boolean, expectedVersion: number) => {
    await writeFeatureSwitch(env as never, { key: 'ads', enabled, expectedVersion, actorId: 'amal', currentStored: !enabled });
    forgetFeatureSwitches();
  };
  await switchAds(true, 0);
  const approve = async (id: string, revision = 1) => {
    const asked = await t.amal('POST', `/ads/campaigns/${id}/propose`, { revision, reason: 'Ready' });
    assert.equal(asked.status, 202, JSON.stringify(asked.body));
    return t.bilal('POST', `/workflows/requests/${asked.result.request.id}/approve`, { checks: [...AD_APPROVAL_CHECKS] });
  };
  assert.equal((await approve(t.campaign.id)).status, 200);
  const app = new Hono();
  app.post('/r', (c) => guestReportSubmit(c as never));
  app.get('/ads', (c) => publicAdsRoute(c as never));
  let n = 0;
  /** Each from a network of its own, unless `ip` says which */
  const report = async ({ ip, ...over }: Json = {}) => {
    n += 1;
    const res = await app.request('/r', { method: 'POST', body: JSON.stringify(body({ entityId: t.campaign.latest.texts.en.creativeId, ...over })), headers: { 'X-API-Key': 'k', 'X-Client-IP': ip ?? `203.0.113.${n}` } }, env);
    return res.status;
  };
  const publicAds = async () => {
    const res = await app.request('/ads', {}, env);
    return [res.headers.get('Cache-Control'), ((await res.json()) as Json).ads];
  };
  const rows = async () => ((await t.reports.prepare('SELECT * FROM reports ORDER BY rowid').all<Json>()).results ?? []) as Json[];
  const act = async (action: string, opts: { roles?: string[]; notes?: string; id?: string; as?: string } = {}) => {
    const reports = (await rows()).filter((r) => r.status === 'pending' && (!opts.id || r.entity_id === opts.id));
    return decide(env as never, { reports: reports.filter((r) => r.entity_id === reports[0].entity_id) as never, action: action as never, notes: opts.notes, actorId: opts.as ?? 'dina', roles: opts.roles ?? ['admin'] });
  };
  /** A new version, written by amal. Approved too, unless only asked for */
  const change = async (revision: number, approved = true) => {
    const { updatedAt } = await now();
    const saved = await t.amal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { weight: revision }), updatedAt });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    if (approved) assert.equal((await approve(t.campaign.id, revision)).status, 200);
    return saved.result.campaign.latest.texts as Record<'en' | 'ar', { creativeId: string }>;
  };
  const ask = (revision: number) => t.amal('POST', `/ads/campaigns/${t.campaign.id}/propose`, { revision, reason: 'Again' });
  const flags = () => errors.flatMap((m) => m.events ?? []).map((e: Json) => e.action.key as string);
  const resolved = () => errors.flatMap((m) => m.resolved ?? []) as string[];
  const now = async (id = t.campaign.id) => (await t.amal('GET', `/ads/campaigns/${id}`)).result.campaign;
  return { ...t, env, switchAds, approve, report, publicAds, rows, act, change, ask, flags, resolved, now };
}

describe('a report of an ad', () => {
  it('takes an ad by its own id, one of five reasons, and a note for "something else"', () => {
    for (const reason of AD_REPORT_REASONS) {
      const parsed = parseGuestReport(body({ reason, details: 'x' })) as { value: Json };
      assert.deepEqual(readAdReport(parsed.value.description), { reason, surface: 'home', note: 'x' });
    }
    assert.deepEqual(parseGuestReport(body({ surface: 'elsewhere' })), { value: { entityType: 'ad', entityId: AD_ID, parentId: null, reason: 'misinformation', description: '[ad misleading]' } });
    for (const [bad, field] of [[{ entityId: 'vid_1' }, 'entityId'], [{ entityId: '' }, 'entityId'], [{ reason: 'spam' }, 'reason'], [{ reason: 'child_safety' }, 'reason'], [{ reason: 'other' }, 'details'], [{ details: 'x'.repeat(1001) }, 'details'], [{ website: 'x' }, 'website']] as const) {
      const parsed = parseGuestReport(body(bad)) as { errors: Json };
      assert.ok(parsed.errors?.[field], JSON.stringify(bad));
    }
    assert.ok('errors' in parseGuestReport({ entityType: 'video', entityId: 'v1', reason: 'misleading' }), 'an ad\'s reasons are for ads');
  });

  it('is kept with its campaign and nothing about the person', async () => {
    const t = await running();
    assert.equal(await t.report({ details: 'Not true' }), 201);
    const [known] = await t.rows();
    assert.deepEqual([known!.entity_type, known!.entity_parent_id, known!.reporter_id, known!.reason, known!.description], ['ad', t.campaign.id, 'guest', 'misinformation', '[ad misleading home]\nNot true']);
    assert.ok(!JSON.stringify(await t.rows()).includes('203.0.113'));
    const told = (await t.reports.prepare("SELECT COUNT(*) AS n FROM admin_notifications WHERE category = 'reports'").first<{ n: number }>())!;
    assert.equal(told.n, 1, 'the trigger came back with the rebuilt table');
  });

  it('about an ad that is not there, or that was never approved, is answered the same and not kept', async () => {
    const t = await running();
    const draft = await t.change(2, false);
    assert.deepEqual([await t.report({ entityId: AD_ID }), await t.report({ entityId: draft.en.creativeId, reason: 'unsuitable' })], [201, 201]);
    assert.deepEqual([(await t.rows()).length, t.flags().length], [0, 0]);
    // The approved one still shows; an earlier version was seen
    await t.report();
    assert.equal((await t.approve(t.campaign.id, 2)).status, 200);
    await t.report();
    await t.report({ entityId: draft.en.creativeId });
    assert.equal((await t.rows()).length, 3);
    // The ads can't be read: nobody can say, so it is kept
    const prepare = t.search.prepare;
    t.search.prepare = (sql: string) => { if (sql.includes('ad_creatives')) throw new Error('down'); return prepare(sql); };
    assert.equal(await t.report({ entityId: AD_ID }), 201);
    t.search.prepare = prepare;
    assert.deepEqual((await t.rows()).slice(3).map((r) => [r.entity_id, r.entity_parent_id]), [[AD_ID, null]]);
  });

  it('has the limits and the human check of every report without an account', async () => {
    const t = await running();
    t.env.ENVIRONMENT = 'production';
    const sent = [];
    for (let i = 0; i < 6; i += 1) sent.push(await t.report({ ip: '198.51.100.7' }));
    assert.deepEqual(sent, [201, 201, 201, 201, 201, 429]);
    t.env.ENVIRONMENT = 'qa';
    Object.assign(t.env, { TURNSTILE_MODE: 'enforce', TURNSTILE_SECRET_KEY: 'secret', TURNSTILE_SITE_KEY: 'site' });
    assert.equal(await t.report(), 403);
    assert.equal((await t.rows()).length, 5);
  });

  it('does not exist while ads are off, or while nobody can say whether they are on', async () => {
    const t = await running();
    assert.deepEqual(await t.publicAds(), ['public, max-age=30', true]);
    assert.ok(!('ads' in (await publicFeatures(t.env as never))), 'its own address, which waits for nothing else');
    await t.switchAds(false, 1);
    assert.equal(await t.report(), 404);
    assert.deepEqual(await t.publicAds(), ['public, max-age=30', false]);
    await t.switchAds(true, 2);
    assert.equal(await t.report(), 201);
    forgetFeatureSwitches();
    const search = t.env.SEARCH_DB;
    t.env.SEARCH_DB = { ...search, prepare: () => { throw new Error('down'); } };
    assert.equal(await t.report(), 503, 'not known is not off');
    assert.deepEqual(await t.publicAds(), ['no-store', null]);
    t.env.SEARCH_DB = search;
    forgetFeatureSwitches();
    assert.equal((await t.rows()).length, 1);
  });

  it('five open ones on a version, in both languages together, alert once and stop nothing', async () => {
    const t = await running();
    const { en, ar } = t.campaign.latest.texts;
    for (let i = 0; i < AD_REPORTS_ALERT - 1; i += 1) await t.report({ entityId: i % 2 ? ar.creativeId : en.creativeId });
    assert.deepEqual(t.flags(), []);
    await t.report();
    await t.report();
    assert.deepEqual([...new Set(t.flags())], [`ad-reports:${t.campaign.id}:1`]);
    assert.equal((await t.now()).status, 'approved');
    await t.act('dismissed', { id: en.creativeId });
    assert.ok(t.resolved().includes(`ad-reports:${t.campaign.id}:1`));
    assert.equal((await t.now()).status, 'approved');
  });

  it('counts once for each network, version and day, and only towards the version it is about', async () => {
    const t = await running();
    for (let i = 0; i < AD_REPORTS_ALERT + 2; i += 1) await t.report({ ip: '198.51.100.7' });
    // One line of IPv6 addresses is one network too
    for (let i = 0; i < AD_REPORTS_ALERT; i += 1) await t.report({ ip: `2001:db8:7:${i}::1` });
    assert.deepEqual([t.flags(), (await t.rows()).length], [[], 2 * AD_REPORTS_ALERT + 2]);
    assert.deepEqual((await t.rows()).slice(0, 2).map((r) => r.description), ['[ad misleading home]', '[ad misleading home again]']);
    await t.report();
    await t.report();
    const second = await t.change(2);
    await t.report({ entityId: second.en.creativeId });
    await t.report({ entityId: second.en.creativeId, ip: '198.51.100.7' });
    assert.deepEqual(t.flags(), [], 'four on version 1 and two on version 2');
    await t.report();
    assert.deepEqual(t.flags(), [`ad-reports:${t.campaign.id}:1`]);
  });

  it('"not modest" and "against Islamic teachings" tell the team with the first one, once a day', async () => {
    const t = await running();
    await t.report({ reason: 'unsuitable' });
    await t.report({ reason: 'against_teachings' });
    await t.report({ reason: 'misleading' });
    assert.deepEqual(t.flags(), [`ad-report-urgent:${t.campaign.id}:1`]);
    await t.act('dismissed');
    assert.ok(t.resolved().includes(`ad-report-urgent:${t.campaign.id}:1`));
  });

  it('alerts nobody while its campaign does not run', async () => {
    const t = await running();
    await t.report();
    await t.act('removed');
    for (let i = 0; i < AD_REPORTS_ALERT + 1; i += 1) await t.report({ reason: i ? 'misleading' : 'unsuitable' });
    assert.deepEqual([t.flags(), (await t.rows()).filter((r) => r.status === 'pending').length], [[], AD_REPORTS_ALERT + 1]);
  });
});

describe('a decision about an ad', () => {
  it('stops its campaign, with who and why in the history', async () => {
    const t = await running();
    await t.report();
    const done = await t.act('removed');
    assert.deepEqual([done.closed.length, done.contentAction.performed, done.contentAction.bannedUserId], [1, true, undefined]);
    const c = await t.now();
    assert.deepEqual([c.status, c.stopped.by, c.stopped.reason], ['stopped', 'dina', 'after_report']);
    const stop = (await t.audit()).filter((a) => a.action === 'ads.campaign-stop');
    assert.deepEqual([stop.length, stop[0]!.key, stop[0]!.actor, stop[0]!.details?.source], [1, `content:ad-campaign:${t.campaign.id}`, 'dina', 'report']);
    // Already stopped: closed, and nothing more is recorded
    await t.report();
    assert.equal((await t.act('removed')).contentAction.performed, false);
    assert.equal((await t.audit()).filter((a) => a.action === 'ads.campaign-stop').length, 1);
  });

  it('refuses the sponsor: all its ads stop and none can start until it is accepted again', async () => {
    const t = await running();
    const second = (await t.amal('POST', '/ads/campaigns', campaignInput(t.sponsor.id, { name: 'Second' }))).result.campaign;
    assert.equal((await t.approve(second.id)).status, 200);
    const other = (await t.amal('POST', '/ads/sponsors', { ...SPONSOR, nameEn: 'Another', website: 'https://dalw.example' })).result.sponsor;
    const others = (await t.amal('POST', '/ads/campaigns', campaignInput(other.id))).result.campaign;
    assert.equal((await t.approve(others.id)).status, 200);
    await t.report();
    await t.act('banned', { notes: 'The wells are not real' });
    assert.deepEqual([(await t.now()).status, (await t.now(second.id)).status, (await t.now(others.id)).status], ['stopped', 'stopped', 'approved']);
    const refused = async () => (await t.amal('GET', `/ads/sponsors/${t.sponsor.id}`)).result.sponsor.refused;
    assert.deepEqual([(await refused()).by, (await refused()).reason], ['dina', 'The wells are not real']);
    const again = () => t.amal('POST', `/ads/campaigns/${second.id}/propose`, { revision: 1, reason: 'Again' });
    assert.deepEqual([(await again()).status, (await again()).body.fields], [400, { sponsorId: 'refused' }]);

    assert.equal((await t.amal('POST', `/ads/sponsors/${t.sponsor.id}/accept`, {})).status, 400, 'with a reason');
    assert.equal((await t.amal('POST', `/ads/sponsors/${t.sponsor.id}/accept`, { reason: 'They sent proof' })).status, 200);
    assert.equal(await refused(), null);
    assert.equal((await t.now()).status, 'stopped', 'its ads start only with an approval');
    assert.equal((await again()).status, 202);
    assert.deepEqual((await t.audit()).filter((a) => /^ads\.sponsor-(refuse|accept)$/.test(a.action)).map((a) => [a.action, a.actor]), [['ads.sponsor-refuse', 'dina'], ['ads.sponsor-accept', 'amal']]);
  });

  it('closes what waits for approval, so nothing stays locked', async () => {
    for (const action of ['removed', 'banned']) {
      const t = await running();
      const { updatedAt } = await t.now();
      assert.equal((await t.amal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { weight: 2 }), updatedAt })).status, 200);
      assert.equal((await t.amal('POST', `/ads/campaigns/${t.campaign.id}/propose`, { revision: 2, reason: 'Ready' })).status, 202);
      await t.report();
      await t.act(action);
      assert.deepEqual([(await t.now()).status, (await t.now()).requestId], ['stopped', null], action);
    }
  });

  it('closes the request to start a stopped ad again, with the report as the reason', async () => {
    const t = await running();
    await t.report();
    await t.act('removed');
    assert.equal((await t.ask(1)).status, 202);
    const requestId = (await t.now()).requestId;
    await t.report();
    const done = await t.act('removed');
    assert.deepEqual([done.contentAction.performed, (await t.now()).status, (await t.now()).requestId], [true, 'stopped', null]);
    assert.notEqual((await t.bilal('POST', `/workflows/requests/${requestId}/approve`, { checks: [...AD_APPROVAL_CHECKS] })).status, 200);
    assert.equal((await t.now()).status, 'stopped');
    const step = await t.search.prepare("SELECT actor, note FROM workflow_steps WHERE request_id = ? AND kind = 'stale'").bind(requestId).first() as Json;
    assert.deepEqual([step.actor, step.note], ['dina', 'after_report']);
  });

  it('a request that cannot be closed leaves the report open', async () => {
    const t = await running();
    await t.report();
    await t.act('removed');
    await t.ask(1);
    await t.report();
    const batch = t.search.batch;
    t.search.batch = async () => { throw new Error('down'); };
    await assert.rejects(t.act('removed'), (e: unknown) => e instanceof DecisionError && e.status === 503);
    t.search.batch = batch;
    assert.equal((await t.rows())[1]!.status, 'pending');
  });

  it('a stop closes every open report about the campaign, a refusal every one about the sponsor, and a failed one gives all back', async () => {
    for (const action of ['removed', 'banned']) {
      const t = await running();
      const second = (await t.amal('POST', '/ads/campaigns', campaignInput(t.sponsor.id, { name: 'Second' }))).result.campaign;
      assert.equal((await t.approve(second.id)).status, 200);
      const { en, ar } = t.campaign.latest.texts;
      const newer = await t.change(2);
      for (const entityId of [en.creativeId, ar.creativeId, newer.en.creativeId, second.latest.texts.en.creativeId]) await t.report({ entityId });
      const states = async () => (await t.rows()).map((r) => r.status);
      const batch = t.search.batch;
      t.search.batch = async () => { throw new Error('down'); };
      await assert.rejects(t.act(action));
      t.search.batch = batch;
      assert.deepEqual(await states(), ['pending', 'pending', 'pending', 'pending']);
      const done = await t.act(action);
      assert.equal(done.closed.length, action === 'removed' ? 3 : 4);
      assert.deepEqual(await states(), ['resolved', 'resolved', 'resolved', action === 'removed' ? 'pending' : 'resolved']);
      const stop = (await t.audit()).find((a) => a.action === 'ads.campaign-stop' && a.key.endsWith(t.campaign.id))!;
      assert.equal((stop.details!.reportIds as string[]).length, done.closed.length);
    }
  });

  it('who wrote or approved the reported version cannot dismiss it, and may stop it; a super admin can, and the log says so', async () => {
    const t = await running();
    await t.report();
    const own = (e: unknown) => e instanceof DecisionError && e.status === 403 && e.code === 'own_ad';
    for (const as of ['amal', 'bilal']) await assert.rejects(t.act('dismissed', { as }), own, as);
    // Old requests are deleted: the campaign itself still says who approved its version
    t.search.raw.exec('PRAGMA foreign_keys = OFF; DROP TRIGGER workflow_requests_guard_delete; DELETE FROM workflow_requests');
    await assert.rejects(t.act('dismissed', { as: 'bilal' }), own);
    assert.equal((await t.act('dismissed', { as: 'mona', roles: ['moderator'] })).closed.length, 1);
    assert.ok(!(await t.audit()).some((a) => a.action === 'ads.report-dismiss-own'));

    await t.report();
    assert.equal((await t.act('dismissed', { as: 'amal', roles: ['super_admin'], notes: 'Checked' })).closed.length, 1);
    const [noted] = (await t.audit()).filter((a) => a.action === 'ads.report-dismiss-own');
    assert.deepEqual([noted!.key, noted!.actor, noted!.details!.reason, noted!.details!.version], [`content:ad-campaign:${t.campaign.id}`, 'amal', 'Checked', 1]);

    await t.report();
    assert.equal((await t.act('removed', { as: 'amal' })).contentAction.performed, true);

    // Nobody can say whose it is: not dismissed now
    await t.report();
    const prepare = t.search.prepare;
    t.search.prepare = (sql: string) => { if (sql.includes('AS own')) throw new Error('down'); return prepare(sql); };
    await assert.rejects(t.act('dismissed'), (e: unknown) => e instanceof DecisionError && e.status === 503);
    t.search.prepare = prepare;
  });

  it('the one who approved an earlier version can dismiss a report about a later one', async () => {
    const t = await running();
    const { updatedAt } = await t.now();
    await t.amal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { weight: 2 }), updatedAt });
    const asked = await t.ask(2);
    assert.equal((await t.as('dina')('POST', `/workflows/requests/${asked.result.request.id}/approve`, { checks: [...AD_APPROVAL_CHECKS] })).status, 200);
    await t.report({ entityId: (await t.now()).latest.texts.en.creativeId });
    await assert.rejects(t.act('dismissed', { as: 'dina' }), (e: unknown) => e instanceof DecisionError && e.code === 'own_ad');
    assert.equal((await t.act('dismissed', { as: 'bilal' })).closed.length, 1);
  });

  it('shows the version that was reported, and what a stop would stop', async () => {
    const t = await running();
    const { ar } = t.campaign.latest.texts;
    const view = async (userId = 'mona', roles = ['moderator']) => adForReport(t.env as never, 'ad', ar.creativeId, { userId, roles });
    const first = (await view()).ad!;
    assert.deepEqual(
      [first.revision, first.language, first.headline, first.sponsor, first.linkUrl, first.showing, first.waiting, first.own, first.canOpen],
      [1, 'ar', 'ماء نظيف لاثنتي عشرة قرية', SPONSOR.nameAr, 'https://dalw.example/wells', 1, null, false, false],
    );
    assert.match(first.imageUrl, /^https:\/\/.*\/ads\/.*\.jpg$/);
    assert.deepEqual([(await view('amal', ['admin'])).ownAd, (await view('amal', ['super_admin'])).ownAd, (await view('dina', ['admin'])).ad!.canOpen], [true, false, true]);
    await t.change(2);
    assert.deepEqual([(await view()).ad!.revision, (await view()).ad!.showing], [1, 2]);
    await t.report();
    await t.act('removed');
    assert.deepEqual([(await view()).ad!.showing, (await view()).ad!.waiting], [null, null]);
    await t.ask(2);
    assert.deepEqual([(await view()).ad!.showing, (await view()).ad!.waiting], [null, 2]);
    assert.deepEqual(await adForReport(t.env as never, 'ad', AD_ID, { userId: 'mona', roles: ['moderator'] }), { ad: null, ownAd: false });
  });

  it('a report about an ad that is gone closes only as dismissed', async () => {
    const t = await running();
    await t.report();
    const gone = t.search.raw;
    gone.exec('PRAGMA foreign_keys = OFF; DELETE FROM ad_creatives');
    for (const action of ['removed', 'banned']) await assert.rejects(t.act(action), (e: unknown) => e instanceof DecisionError && e.code === 'item_gone', action);
    assert.equal((await t.rows())[0]!.status, 'pending');
    assert.equal((await t.act('dismissed')).closed.length, 1);
  });

  it('a note is the reason of the stop, so it is no longer than one', async () => {
    const t = await running();
    await t.report();
    await assert.rejects(t.act('removed', { notes: 'x'.repeat(501) }), (e: unknown) => e instanceof DecisionError && e.status === 400);
    assert.equal((await t.now()).status, 'approved');
    await t.act('removed', { notes: 'x'.repeat(500) });
    assert.equal((await t.now()).stopped.reason.length, 500);
  });

  it('needs ads:manage, has no other outcome, and a failed change leaves the report open and no history', async () => {
    const t = await running();
    await t.report();
    const refusedWith = (status: number) => (e: unknown) => e instanceof DecisionError && e.status === status;
    for (const action of ['removed', 'banned']) await assert.rejects(t.act(action, { roles: ['moderator'] }), refusedWith(403));
    for (const action of ['warning', 'deleted']) await assert.rejects(t.act(action), refusedWith(409));
    const batch = t.search.batch;
    t.search.batch = async () => { throw new Error('down'); };
    await assert.rejects(t.act('removed'), refusedWith(503));
    t.search.batch = batch;
    assert.equal((await t.rows())[0]!.status, 'pending');
    assert.ok(!(await t.audit()).some((a) => a.action === 'ads.campaign-stop'));
    assert.equal((await t.act('dismissed', { roles: ['moderator'] })).closed.length, 1);
  });

  it('a review that starts is in the history of its campaign', async () => {
    const t = await running();
    await t.report();
    await setReportReview(t.reports as never, (await t.rows())[0]!.id, true, 'mona', ['moderator']);
    assert.ok((await t.audit()).some((a) => a.key === `content:ad-campaign:${t.campaign.id}` && a.action === 'report-review-start'));
  });
});

it('migration 0080 keeps every report, index and trigger, and notifies nobody again', () => {
  const dir = join(process.cwd(), 'migrations');
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const db = new DatabaseSync(':memory:');
  const run = (f: string) => db.exec(readFileSync(join(dir, f), 'utf8'));
  for (const f of files.filter((x) => x < '0080')) run(f);
  const objects = () => (db.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'reports' AND type <> 'table' ORDER BY name").all() as Json[]).map((o) => ({ ...o, sql: o.sql?.replace(/\s+/g, ' ') }));
  db.exec("INSERT INTO reports (id, entity_type, entity_id, entity_parent_id, reporter_id, reason, description, status, moderator_notes, banned_user_id) VALUES ('r1', 'live_chat', 'm1', 's1', 'u1', 'spam', 'text', 'pending', 'n', 'b')");
  const [rows, before, told] = [db.prepare('SELECT * FROM reports').all(), objects(), db.prepare('SELECT * FROM admin_notifications').all()];
  assert.throws(() => db.exec("INSERT INTO reports (id, entity_type, entity_id, reporter_id, reason) VALUES ('r2', 'ad', 'a', 'guest', 'other')"));
  run(files.find((f) => f.startsWith('0080'))!);
  assert.deepEqual(db.prepare('SELECT * FROM reports').all(), rows);
  assert.deepEqual(objects(), before);
  assert.deepEqual(db.prepare('SELECT * FROM admin_notifications').all(), told);
  db.exec("INSERT INTO reports (id, entity_type, entity_id, reporter_id, reason) VALUES ('r2', 'ad', 'a', 'guest', 'other')");
});
