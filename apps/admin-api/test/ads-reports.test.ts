/** Reports of our own ads (wiki AUN-ADS §7, migration 0080): how they are taken, what they alert, and what a decision does. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { AD_APPROVAL_CHECKS, AD_REPORT_REASONS, forgetFeatureSwitches, readAdReport, writeFeatureSwitch } from '@al-ummah/shared-types';
import { publicFeatures } from '../src/lib/public-features';
import { guestReportSubmit, parseGuestReport } from '../src/endpoints/moderation/GuestReportSubmit';
import { AD_REPORTS_ALERT } from '../src/lib/ads/reports';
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
  let n = 0;
  const report = async (over: Json = {}) => {
    n += 1;
    const res = await app.request('/r', { method: 'POST', body: JSON.stringify(body({ entityId: t.campaign.latest.texts.en.creativeId, ...over })), headers: { 'X-API-Key': 'k', 'X-Client-IP': `203.0.113.${n}` } }, env);
    return res.status;
  };
  const rows = async () => ((await t.reports.prepare('SELECT * FROM reports ORDER BY rowid').all<Json>()).results ?? []) as Json[];
  const act = async (action: string, opts: { roles?: string[]; notes?: string; id?: string } = {}) => {
    const reports = (await rows()).filter((r) => r.status === 'pending' && (!opts.id || r.entity_id === opts.id));
    return decide(env as never, { reports: reports.filter((r) => r.entity_id === reports[0].entity_id) as never, action: action as never, notes: opts.notes, actorId: 'dina', roles: opts.roles ?? ['admin'] });
  };
  const flags = () => errors.flatMap((m) => m.events ?? []).map((e: Json) => e.action.key as string);
  const resolved = () => errors.flatMap((m) => m.resolved ?? []) as string[];
  const now = async (id = t.campaign.id) => (await t.amal('GET', `/ads/campaigns/${id}`)).result.campaign;
  return { ...t, env, switchAds, approve, report, rows, act, flags, resolved, now };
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

  it('is kept with its campaign and nothing about the person, and answers the same for an ad that is not there', async () => {
    const t = await running();
    assert.deepEqual([await t.report({ details: 'Not true' }), await t.report({ entityId: AD_ID })], [201, 201]);
    const [known, unknown] = await t.rows();
    assert.deepEqual([known!.entity_type, known!.entity_parent_id, known!.reporter_id, known!.reason, known!.description], ['ad', t.campaign.id, 'guest', 'misinformation', '[ad misleading home]\nNot true']);
    assert.equal(unknown!.entity_parent_id, null);
    assert.ok(!JSON.stringify(await t.rows()).includes('203.0.113'));
    const told = (await t.reports.prepare("SELECT COUNT(*) AS n FROM admin_notifications WHERE category = 'reports'").first<{ n: number }>())!;
    assert.equal(told.n, 2, 'the trigger came back with the rebuilt table');
  });

  it('does not exist while ads are off, or while nobody can say whether they are on', async () => {
    const t = await running();
    assert.equal((await publicFeatures(t.env as never)).ads, true);
    await t.switchAds(false, 1);
    assert.equal(await t.report(), 404);
    assert.equal((await publicFeatures(t.env as never)).ads, undefined);
    await t.switchAds(true, 2);
    assert.equal(await t.report(), 201);
    forgetFeatureSwitches();
    const search = t.env.SEARCH_DB;
    t.env.SEARCH_DB = { ...search, prepare: () => { throw new Error('down'); } };
    assert.equal(await t.report(), 404);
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
    assert.deepEqual(t.resolved(), [`ad-reports:${t.campaign.id}:1`]);
    assert.equal((await t.now()).status, 'approved');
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
