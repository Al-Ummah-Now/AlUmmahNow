/** Reports of direct ads (docs/features/ads.md, migration 0080): how they are taken, and what a decision does. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { AD_REPORT_REASONS, forgetFeatureSwitches, readAdReport, writeFeatureSwitch } from '@al-ummah/shared-types';
import { publicAdsRoute, publicFeatures } from '../src/lib/public-features';
import { guestReportSubmit, parseGuestReport } from '../src/endpoints/moderation/GuestReportSubmit';
import { reportedAdView } from '../src/lib/ads/reports';
import { decide, DecisionError } from '../src/lib/moderation/reportDecision';
import { setReportReview } from '../src/lib/moderation/reportReview';
import { ID, withAd } from './ads-support';

type Json = Record<string, any>;
const OTHER = `adc_${'0b'.repeat(16)}`;
const body = (over: Json = {}) => ({ entityType: 'ad', entityId: ID, reason: 'misleading', surface: 'home', details: '', website: '', ...over });

/** An ad that is on, and the guest path. */
async function running() {
  const t = await withAd();
  const env = { ...t.env, queue: { send: async () => undefined } } as Json;
  const switchAds = async (enabled: boolean, expectedVersion: number) => {
    await writeFeatureSwitch(env as never, { key: 'ads', enabled, expectedVersion, actorId: 'amal', currentStored: !enabled });
    forgetFeatureSwitches();
  };
  await switchAds(true, 0);
  const app = new Hono();
  app.post('/r', (c) => guestReportSubmit(c as never));
  app.get('/ads', (c) => publicAdsRoute(c as never));
  let n = 0;
  /** Each from a network of its own, unless `ip` says which */
  const report = async ({ ip, ...over }: Json = {}) => {
    n += 1;
    return (await app.request('/r', { method: 'POST', body: JSON.stringify(body(over)), headers: { 'X-API-Key': 'k', 'X-Client-IP': ip ?? `203.0.113.${n}` } }, env)).status;
  };
  const publicAds = async () => {
    const res = await app.request('/ads', {}, env);
    return [res.headers.get('Cache-Control'), ((await res.json()) as Json).ads];
  };
  const rows = async () => ((await t.reports.prepare('SELECT * FROM reports ORDER BY rowid').all<Json>()).results ?? []) as Json[];
  const act = async (action: string, opts: { roles?: string[]; notes?: string } = {}) =>
    decide(env as never, { reports: (await rows()).filter((r) => r.status === 'pending') as never, action: action as never, notes: opts.notes, actorId: 'dina', roles: opts.roles ?? ['admin'] });
  const isOn = async () => (await t.amal('GET', '/ads')).result.ads[0].on as boolean;
  const turnedOff = async () => (await t.audit()).filter((a) => a.action === 'ads.turn-off');
  return { ...t, env, switchAds, report, publicAds, rows, act, isOn, turnedOff };
}

/** What a statement with this in it meets */
function failing(t: { search: any }, part: string) {
  const prepare = t.search.prepare;
  t.search.prepare = (sql: string) => { if (sql.includes(part)) throw new Error('down'); return prepare(sql); };
  return () => void (t.search.prepare = prepare);
}
const refusedWith = (status: number, code?: string) => (e: unknown) => e instanceof DecisionError && e.status === status && (!code || e.code === code);

describe('a report of an ad', () => {
  it('takes an ad by its id, one of five reasons, and a note for "something else"', () => {
    for (const reason of AD_REPORT_REASONS) {
      const parsed = parseGuestReport(body({ reason, details: 'x' })) as { value: Json };
      assert.deepEqual(readAdReport(parsed.value.description), { reason, surface: 'home', note: 'x' });
    }
    assert.deepEqual(parseGuestReport(body({ surface: 'elsewhere' })), { value: { entityType: 'ad', entityId: ID, parentId: null, reason: 'misinformation', description: '[ad misleading]' } });
    for (const [bad, field] of [[{ entityId: 'vid_1' }, 'entityId'], [{ entityId: '' }, 'entityId'], [{ reason: 'spam' }, 'reason'], [{ reason: 'child_safety' }, 'reason'], [{ reason: 'other' }, 'details'], [{ details: 'x'.repeat(1001) }, 'details'], [{ website: 'x' }, 'website']] as const) {
      const parsed = parseGuestReport(body(bad)) as { errors: Json };
      assert.ok(parsed.errors?.[field], JSON.stringify(bad));
    }
    assert.ok('errors' in parseGuestReport({ entityType: 'video', entityId: 'v1', reason: 'misleading' }), 'an ad\'s reasons are for ads');
  });

  it('is kept with nothing about the person, and turns nothing off', async () => {
    const t = await running();
    assert.equal(await t.report({ details: 'Not true' }), 201);
    const [known] = await t.rows();
    assert.deepEqual([known!.entity_type, known!.entity_id, known!.reporter_id, known!.reason, known!.description], ['ad', ID, 'guest', 'misinformation', '[ad misleading home]\nNot true']);
    assert.ok(!JSON.stringify(await t.rows()).includes('203.0.113'));
    const told = (await t.reports.prepare("SELECT COUNT(*) AS n FROM admin_notifications WHERE category = 'reports'").first<{ n: number }>())!;
    assert.equal(told.n, 1, 'the trigger came back with the rebuilt table');
    for (let i = 0; i < 6; i += 1) await t.report({ reason: 'unsuitable' });
    assert.equal(await t.isOn(), true);
  });

  it('about an ad that is not there is answered the same and not kept; kept when nobody can say', async () => {
    const t = await running();
    assert.equal(await t.report({ entityId: OTHER }), 201);
    assert.equal((await t.rows()).length, 0);
    const back = failing(t, 'FROM ads');
    assert.equal(await t.report({ entityId: OTHER }), 201);
    back();
    assert.deepEqual((await t.rows()).map((r) => r.entity_id), [OTHER]);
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
});

describe('a decision about an ad', () => {
  it('turns it off, with who and why in the audit log', async () => {
    const t = await running();
    await t.report();
    const done = await t.act('removed', { notes: 'The wells are not real' });
    assert.deepEqual([done.closed.length, done.contentAction.performed, await t.isOn()], [1, true, false]);
    const [off] = await t.turnedOff();
    assert.deepEqual([off!.key, off!.actor, off!.details!.name, off!.details!.reason], [`content:ad-item:${ID}`, 'dina', 'dalw.example', 'The wells are not real']);
    // Off already: closed, and nothing more is recorded
    await t.report();
    assert.equal((await t.act('removed')).contentAction.performed, false);
    assert.equal((await t.turnedOff()).length, 1);
  });

  it('shows the ad as it is now', async () => {
    const t = await running();
    const view = (id: string, roles: string[]) => reportedAdView(t.env, id, roles);
    const seen = (await view(ID, ['moderator']))!;
    assert.deepEqual([seen.name, seen.link, seen.on, seen.canOpen, seen.media.video], ['dalw.example', 'https://dalw.example/wells', true, false, null]);
    assert.match(seen.media.image, /^https:\/\/.*\/ads\/.*\.jpg$/);
    assert.equal((await view(ID, ['admin']))!.canOpen, true);
    assert.equal(await view(OTHER, ['admin']), null);
  });

  it('about an ad that is gone closes only as dismissed', async () => {
    const t = await running();
    await t.report();
    await t.amal('DELETE', `/ads/${ID}`);
    await assert.rejects(t.act('removed'), refusedWith(409, 'item_gone'));
    assert.equal((await t.rows())[0]!.status, 'pending');
    assert.equal((await t.act('dismissed')).closed.length, 1);
  });

  it('needs ads:manage, has no other outcome, and a failed change leaves the report open and no history', async () => {
    const t = await running();
    await t.report();
    await assert.rejects(t.act('removed', { roles: ['moderator'] }), refusedWith(403));
    for (const action of ['warning', 'deleted', 'banned']) await assert.rejects(t.act(action), refusedWith(409));
    const back = failing(t, 'UPDATE ads');
    await assert.rejects(t.act('removed'), refusedWith(503));
    back();
    assert.deepEqual([(await t.rows())[0]!.status, (await t.turnedOff()).length, await t.isOn()], ['pending', 0, true]);
    assert.equal((await t.act('dismissed', { roles: ['moderator'] })).closed.length, 1);
    assert.equal(await t.isOn(), true);
  });

  it('a review that starts is in the history of the ad', async () => {
    const t = await running();
    await t.report();
    await setReportReview(t.reports as never, (await t.rows())[0]!.id, true, 'mona', ['moderator']);
    assert.ok((await t.audit()).some((a) => a.key === `content:ad-item:${ID}` && a.action === 'report-review-start'));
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
