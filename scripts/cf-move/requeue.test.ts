import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Cloudflare } from './cloudflare.ts';
import { clearD1Checkpoints, copyD1, dumpByQuery, kvRead, resetTargetCopies } from './copy.ts';
import { freeze } from './cutover.ts';
import { inventory as scanInventory, type Inventory, zones } from './inventory.ts';
import type { IdMap } from './provision.ts';
import { captureUnfinishedJobs, recoveredOnTarget, requeueJobs, requeueMessage, requeuedFromDatabase } from './requeue.ts';

const src = '1'.repeat(32);
const dst = '2'.repeat(32);
const respond = (result: unknown) => Response.json({success: true, result});

/** A Cloudflare API stand-in: D1 query calls run on node:sqlite databases; queue batch pushes are recorded. */
function fake(account: string, databases: Record<string, DatabaseSync>, pushed: {queue: string; messages: any[]}[] = []) {
  return new Cloudflare(account, 'fixture-token', async (url, request) => {
    const path = new URL(String(url)).pathname;
    const body = request?.body ? JSON.parse(String(request.body)) : undefined;
    const d1 = path.match(/\/d1\/database\/([^/]+)\/query$/);
    if (d1) {
      const db = databases[d1[1]];
      // D1 runs every statement of a request; node:sqlite's prepare takes the first only.
      if (!body.params && body.sql.split(';').filter((part: string) => part.trim()).length > 1) {
        db.exec(body.sql);
        return respond([{success: true, results: []}]);
      }
      const results = db.prepare(body.sql).all(...(body.params ?? []));
      return respond([{success: true, results: results.map(row => ({...row}))}]);
    }
    const queue = path.match(/\/queues\/([^/]+)\/messages\/batch$/);
    if (queue) {
      pushed.push({queue: queue[1], messages: body.messages});
      return respond({});
    }
    throw new Error('Unexpected call ' + path);
  }, async () => {});
}

const search = (name: string): Inventory['resources'][number] => ({kind: 'd1', name, id: 'src-search', policy: 'copy', refs: [], bindings: []});
const qaInventory: Inventory = {env: 'qa', zones, excluded: [], workers: [], resources: [
  search('al-ummah-now-search-qa'),
  {kind: 'queue', name: 'al-ummah-now-admin-jobs-qa', refs: [], bindings: []},
  {kind: 'queue', name: 'al-ummah-now-run-erase-qa', refs: [], bindings: []},
  {kind: 'queue', name: 'al-ummah-now-dlq-qa', policy: 'dlq', refs: [], bindings: []},
]};
const map: IdMap = {version: 1, env: 'qa', sourceAccount: src, targetAccount: dst, widgets: {},
  ids: {'src-search': 'dst-search'},
  queues: {'al-ummah-now-admin-jobs-qa': 'q-admin', 'al-ummah-now-run-erase-qa': 'q-erase', 'al-ummah-now-dlq-qa': 'q-dlq'}};

function jobsDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE admin_jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, run_id TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, next_run_at TEXT)`);
  const insert = db.prepare('INSERT INTO admin_jobs VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run('j-queued', 'channel.purge', 'queued', 'run-1', '2026-11-30T01:00:00.000Z', '2026-11-30T01:00:00.000Z', null);
  insert.run('j-waiting', 'user.erase-media', 'queued', 'run-2', '2026-11-30T01:01:00.000Z', '2026-11-30T02:00:00.000Z', '2026-11-30T14:00:00.000Z');
  insert.run('j-retrying', 'billing.refund', 'retrying', 'run-3', '2026-11-30T01:02:00.000Z', '2026-11-30T02:00:00.000Z', '2026-11-30T02:03:00.000Z');
  insert.run('j-later', 'user.erase-run', 'running', 'run-4', '2026-11-30T01:03:00.000Z', '2026-11-30T02:00:00.000Z', null);
  insert.run('j-done', 'video.purge', 'succeeded', 'run-5', '2026-11-30T01:04:00.000Z', '2026-11-30T02:00:00.000Z', null);
  insert.run('j-failed', 'video.purge', 'failed', 'run-6', '2026-11-30T01:05:00.000Z', '2026-11-30T02:00:00.000Z', null);
  return db;
}

test('only the admin job queues are rebuilt from the database', () => {
  for (const name of ['al-ummah-now-admin-jobs', 'al-ummah-now-admin-jobs-qa', 'al-ummah-now-run-erase-stage']) assert.ok(requeuedFromDatabase(name), name);
  for (const name of ['al-ummah-now-videos-qa', 'al-ummah-now-admin-jobs-qa-dlq', 'al-ummah-now-dlq']) assert.ok(!requeuedFromDatabase(name), name);
  assert.match(recoveredOnTarget('al-ummah-now-cms-variants-qa')!, /variant sweep/);
  assert.match(recoveredOnTarget('al-ummah-now-admin-jobs-stage')!, /re-queued on the target/);
  for (const name of ['al-ummah-now-cms-feed-stage', 'al-ummah-now-account-events-qa', 'account-events-qa', 'account-events']) {
    assert.ok(recoveredOnTarget(name), name);
  }
  // Nothing on the target rebuilds these: the cutover bridge carries their messages (bridge.ts)
  for (const name of ['al-ummah-now-cms-variants-dlq-qa', 'al-ummah-now-errors-qa', 'al-ummah-now-videos', 'al-ummah-now-contact-mail-qa',
    'al-ummah-now-status-notify-qa', 'auth-moderation-requests-qa', 'al-ummah-cost-jobs-qa', 'al-ummah-now-cms-ai-qa', 'audit-events-qa',
    'moderation-actions-qa', 'al-ummah-now-processing-check-qa', 'al-ummah-now-transcode-qa', 'account-events-dlq-qa']) {
    assert.equal(recoveredOnTarget(name), undefined, name);
  }
});

test('every D1 database is copied, the search DB included', () => {
  const root = mkdtempSync(join(tmpdir(), 'cf-move-inv-'));
  try {
    for (const repo of ['AlUmmahNow', 'AlUmmahNowAuth', 'AlUmmahNowCMS', 'AlUmmahNowUI']) {
      mkdirSync(join(root, repo, 'apps', 'api'), {recursive: true});
      execFileSync('git', ['init', '-q'], {cwd: join(root, repo)});
    }
    writeFileSync(join(root, 'AlUmmahNow', 'apps', 'api', 'wrangler.qa.jsonc'), JSON.stringify({
      name: 'al-ummah-now-api-qa', d1_databases: [
        {binding: 'SEARCH_DB', database_name: 'al-ummah-now-search-qa', database_id: 's'},
        {binding: 'AUTH_DB', database_name: 'al-ummah-now-d1-qa', database_id: 'a'},
      ],
    }));
    execFileSync('git', ['add', '.'], {cwd: join(root, 'AlUmmahNow')});
    const found = scanInventory(root, 'qa').resources.filter(r => r.kind === 'd1');
    assert.deepEqual(found.map(r => [r.name, r.policy]).sort(), [['al-ummah-now-d1-qa', 'copy'], ['al-ummah-now-search-qa', 'copy']]);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('the unfinished jobs of the copy are recorded and each gets one delivery on its own queue', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-requeue-'));
  try {
    const db = jobsDb();
    const pushed: {queue: string; messages: any[]}[] = [];
    const target = fake(dst, {'dst-search': db}, pushed);
    const lines: string[] = [];
    const jobs = await captureUnfinishedJobs(target, qaInventory, map, directory, line => lines.push(line));
    assert.deepEqual(jobs.map(job => job.id), ['j-queued', 'j-waiting', 'j-retrying', 'j-later']);
    assert.match(lines[0], /4 \(channel\.purge 1, user\.erase-media 1, billing\.refund 1, user\.erase-run 1\)/);

    // After the copy the target finished one job and moved another on: neither gets a delivery.
    db.prepare("UPDATE admin_jobs SET status = 'succeeded', updated_at = '2026-11-30T03:00:00.000Z' WHERE id = 'j-queued'").run();
    db.prepare("UPDATE admin_jobs SET updated_at = '2026-11-30T03:00:00.000Z' WHERE id = 'j-retrying'").run();
    const now = Date.parse('2026-11-30T04:00:00.000Z');
    const result = await requeueJobs(target, qaInventory, map, directory, () => {}, () => now);
    assert.deepEqual(result, {sent: 2, skipped: 2});
    assert.deepEqual(pushed.map(p => [p.queue, p.messages.map(m => m.body.payload.jobId)]), [['q-admin', ['j-waiting']], ['q-erase', ['j-later']]]);
    const waiting = pushed[0].messages[0];
    assert.equal(waiting.content_type, 'json');
    assert.equal(waiting.body.type, 240);
    assert.deepEqual(waiting.body.payload, {jobId: 'j-waiting', runId: 'run-2', ifUnmovedSince: '2026-11-30T02:00:00.000Z'});
    assert.equal(waiting.delay_seconds, 10 * 3600, 'the remaining wait is kept');
    assert.equal(pushed[1].messages[0].delay_seconds, undefined, 'a put-off delivery runs at once');

    // A resumed cutover sends nothing twice.
    assert.deepEqual(await requeueJobs(target, qaInventory, map, directory, () => {}, () => now), {sent: 0, skipped: 0});
    assert.equal(pushed.length, 2);
    const record = JSON.parse(readFileSync(join(directory, 'admin-jobs-requeue.json'), 'utf8'));
    assert.deepEqual(record.sent.sort(), ['j-later', 'j-waiting']);
    assert.deepEqual(record.skipped.sort(), ['j-queued', 'j-retrying']);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('a delivery never waits past the queue limit, and an unparseable timestamp drops only the guard', () => {
  const now = Date.parse('2026-11-30T00:00:00.000Z');
  const far = requeueMessage({id: 'j', kind: 'k', status: 'queued', runId: null, updatedAt: '2026-11-29 23:00:00', nextRunAt: '2026-12-05T00:00:00.000Z'}, now);
  assert.equal(far.delay_seconds, 43_200);
  assert.deepEqual(far.body.payload, {jobId: 'j'});
  const overdue = requeueMessage({id: 'j', kind: 'k', status: 'retrying', runId: 'r', updatedAt: '2026-11-29T23:00:00Z', nextRunAt: '2026-11-29T23:30:00.000Z'}, now);
  assert.equal('delay_seconds' in overdue, false);
});

test('the re-queue refuses to run without the record from the final copy', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-requeue-'));
  try {
    await assert.rejects(requeueJobs(fake(dst, {}), qaInventory, map, directory, () => {}), /No admin job record/);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

function searchLikeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE search_videos (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, score REAL, thumb BLOB);
    CREATE VIRTUAL TABLE search_videos_fts USING fts5 (title, body, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
    CREATE TABLE billing_payments (id TEXT PRIMARY KEY, amount INTEGER NOT NULL, note TEXT) WITHOUT ROWID;
    CREATE TABLE admin_job_log (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, event TEXT NOT NULL);
    CREATE INDEX idx_log_job ON admin_job_log (job_id);
    CREATE TABLE audit (n INTEGER);
    CREATE TRIGGER log_audit AFTER INSERT ON admin_job_log BEGIN INSERT INTO audit VALUES (NEW.id); END;
    CREATE VIEW recent AS SELECT * FROM admin_job_log;
  `);
  const video = db.prepare('INSERT INTO search_videos (rowid, id, score, thumb) VALUES (?, ?, ?, ?)');
  const fts = db.prepare('INSERT INTO search_videos_fts (rowid, title, body) VALUES (?, ?, ?)');
  for (let i = 1; i <= 7; i++) {
    video.run(i * 3, 'v' + i, i / 10, Buffer.from([i, 0, 255]));
    fts.run(i * 3, `Video ${i} it's`, 'مرئي ' + i);
  }
  for (let i = 0; i < 5; i++) db.prepare('INSERT INTO billing_payments VALUES (?, ?, ?)').run('p' + i, 100 * i, i % 2 ? null : 'line\nbreak');
  for (let i = 0; i < 4; i++) db.prepare('INSERT INTO admin_job_log (job_id, event) VALUES (?, ?)').run('j' + (i % 2), 'queued');
  return db;
}

test('a database with FTS tables is dumped row by row and imports into an identical copy', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-d1-'));
  try {
    const source = searchLikeDb();
    const dump = join(directory, 'dump.sql');
    await dumpByQuery(fake(src, {s: source}), 's', dump, 3);
    const text = readFileSync(dump, 'utf8');
    assert.ok(!/search_videos_fts_(data|idx|content|docsize|config)/.test(text), 'shadow tables are left to SQLite');
    const lines = text.split('\n');
    assert.ok(lines.findIndex(line => line.startsWith('CREATE TRIGGER')) > lines.findLastIndex(line => line.startsWith('INSERT INTO')), 'triggers come after the rows');

    const copy = new DatabaseSync(':memory:');
    copy.exec(text);
    const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map(row => ({...row}));
    for (const sql of [
      'SELECT rowid, id, score, typeof(score) t, hex(thumb) h FROM search_videos ORDER BY rowid',
      'SELECT rowid, title, body FROM search_videos_fts ORDER BY rowid',
      'SELECT * FROM billing_payments ORDER BY id',
      'SELECT * FROM admin_job_log ORDER BY id',
      'SELECT * FROM audit ORDER BY n',
    ]) assert.deepEqual(all(copy, sql), all(source, sql), sql);
    assert.deepEqual(all(copy, "SELECT rowid FROM search_videos_fts WHERE search_videos_fts MATCH 'Vid*' ORDER BY rowid").length, 7, 'the index answers');
    copy.exec("INSERT INTO admin_job_log (job_id, event) VALUES ('j9', 'started')");
    assert.equal(all(copy, 'SELECT COUNT(*) n FROM audit')[0].n, 5, 'triggers work after the import');
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('a row too long for one D1 statement is written in pieces that rebuild it exactly', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-d1-'));
  try {
    const source = new DatabaseSync(':memory:');
    source.exec(`
      CREATE VIRTUAL TABLE search_transcripts_fts USING fts5 (body, tokenize = 'unicode61 remove_diacritics 2');
      CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT, small INTEGER) WITHOUT ROWID;
      CREATE TABLE logs (id INTEGER PRIMARY KEY, body TEXT);`);
    const long = Array.from({length: 30_000}, (_, i) => `كلمة ${i} it's "quoted"; `).join('');
    source.prepare('INSERT INTO search_transcripts_fts (rowid, body) VALUES (?, ?)').run(42, long);
    source.prepare('INSERT INTO notes VALUES (?, ?, ?)').run("k'1", long, 7);
    source.prepare('INSERT INTO logs VALUES (?, ?)').run(5, long);
    const dump = join(directory, 'dump.sql');
    await dumpByQuery(fake(src, {s: source}), 's', dump);
    const statements = readFileSync(dump, 'utf8').split(/;\n(?=INSERT|UPDATE|CREATE|PRAGMA)/);
    assert.ok(statements.every(statement => Buffer.byteLength(statement) < 100_000), 'every statement is under D1\'s limit');
    const copy = new DatabaseSync(':memory:');
    copy.exec(readFileSync(dump, 'utf8'));
    assert.equal(copy.prepare('SELECT body FROM search_transcripts_fts WHERE rowid = 42').get()!.body, long);
    assert.deepEqual({...copy.prepare('SELECT * FROM notes').get()}, {id: "k'1", body: long, small: 7});
    assert.equal(copy.prepare('SELECT body FROM logs WHERE id = 5').get()!.body, long);
    assert.equal(copy.prepare("SELECT COUNT(*) n FROM search_transcripts_fts WHERE search_transcripts_fts MATCH 'quoted'").get()!.n, 1);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('copyD1 reads an FTS database through the query API, imports it and verifies row counts; the reset empties it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-d1-'));
  try {
    const sourceDb = searchLikeDb();
    const targetDb = new DatabaseSync(':memory:');
    const source = fake(src, {'src-search': sourceDb});
    const target = fake(dst, {'dst-search': targetDb});
    const calls: string[][] = [];
    // Stands in for Wrangler: an export must never run (D1 refuses FTS databases); the import runs the file on the target.
    const run = ((_bin: string, args: string[]) => {
      calls.push(args);
      assert.ok(!args.includes('export'), 'D1 export is not used for a database with virtual tables');
      targetDb.exec(readFileSync(args[args.indexOf('--file') + 1], 'utf8'));
      return Buffer.alloc(0);
    }) as never;
    const tables = await copyD1(search('al-ummah-now-search-qa'), source, target, {source: 's', target: 't'}, map, directory, run);
    assert.deepEqual(tables, {admin_job_log: 4, audit: 4, billing_payments: 5, search_videos: 7, search_videos_fts: 7});
    assert.equal(calls.length, 1);

    const lines: string[] = [];
    await resetTargetCopies(target, {...qaInventory, resources: [search('al-ummah-now-search-qa')]}, map, line => lines.push(line));
    assert.deepEqual(targetDb.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all(), []);
    assert.match(lines[0], /Reset target D1 al-ummah-now-search-qa \(7 objects dropped\)/);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('freeze logs delayed messages that come due after the pause and carries on: rebuilt or bridged, none is lost', async () => {
  const run = async (queueName: string) => {
    let paused = false;
    const lines: string[] = [];
    const cf = new Cloudflare(src, 'source-fixture', async (url, request) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/metrics')) return respond({backlog_count: paused && path.includes('/work/') ? 2 : 0});
      if (request?.method === 'GET') return respond({settings: {delivery_paused: true}});
      paused = true;
      return respond({});
    });
    const inventory: Inventory = {env: 'qa', zones, excluded: [], workers: [], resources: [{kind: 'queue', name: queueName, refs: [], bindings: []}]};
    const result = await freeze(cf, [{inventory, dashboard: {sourceAccount: src, collectedAt: '', issues: [],
      results: {queues: [{queue_name: queueName, queue_id: 'work'}]}}}],
    {activate: async () => {}, verify: async () => {}, seal: async () => {}, flush: async () => {}}, async () => {}, async () => {}, line => lines.push(line));
    return {result, lines};
  };
  const {result, lines} = await run('al-ummah-now-admin-jobs-qa');
  assert.deepEqual(result, {refilled: {'al-ummah-now-admin-jobs-qa': 2}});
  assert.equal(lines.filter(line => /holds 2 delayed message/.test(line)).length, 1, 'logged once');
  // Erasure, push retries and audit events have no other record: the bridge sends them to the target.
  for (const name of ['al-ummah-now-videos-qa', 'audit-events-qa']) {
    const bridged = await run(name);
    assert.deepEqual(bridged.result.refilled, {[name]: 2});
    assert.ok(bridged.lines.some(line => line.includes(name + ' holds 2 delayed message(s)') && /cutover bridge sends them/.test(line)));
  }
  const variants = await run('al-ummah-now-cms-variants-qa');
  assert.deepEqual(variants.result.refilled, {'al-ummah-now-cms-variants-qa': 2});
  assert.ok(variants.lines.some(line => /cms-variants-qa holds 2 delayed message.*variant sweep/.test(line)));
});

test('copyD1 copies a plain database through the query API: long rows split, AUTOINCREMENT counters kept', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-d1-'));
  try {
    const sourceDb = new DatabaseSync(':memory:');
    sourceDb.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);
      CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT);
      CREATE INDEX notes_body ON notes (body);`);
    const long = 'نص ' + 'x'.repeat(150_000);
    sourceDb.prepare('INSERT INTO notes (body) VALUES (?)').run('short');
    sourceDb.prepare('INSERT INTO notes (body) VALUES (?)').run(long);
    sourceDb.prepare('INSERT INTO notes (body) VALUES (?)').run('deleted later');
    sourceDb.exec("DELETE FROM notes WHERE body = 'deleted later'");
    sourceDb.prepare('INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)').run('0001_init.sql', '2026-11-30');
    const targetDb = new DatabaseSync(':memory:');
    const source = fake(src, {'src-main': sourceDb});
    const target = fake(dst, {'dst-main': targetDb});
    const run = ((_bin: string, args: string[]) => {
      assert.ok(!args.includes('export'), 'D1 export is never used');
      const sql = readFileSync(args[args.indexOf('--file') + 1], 'utf8');
      for (const statement of sql.split(';\n')) assert.ok(Buffer.byteLength(statement) < 100_000, 'every statement is under the D1 limit');
      targetDb.exec(sql);
      return Buffer.alloc(0);
    }) as never;
    const main = {kind: 'd1', name: 'al-ummah-now-d1-qa', id: 'src-main', policy: 'copy', refs: [], bindings: []} as Inventory['resources'][number];
    const tables = await copyD1(main, source, target, {source: 's', target: 't'}, {...map, ids: {'src-main': 'dst-main'}}, directory, run);
    assert.deepEqual(tables, {d1_migrations: 1, notes: 2});
    assert.equal((targetDb.prepare('SELECT body FROM notes WHERE id = 2').get() as {body: string}).body, long);
    // The deleted row's id is not handed out again
    targetDb.prepare('INSERT INTO notes (body) VALUES (?)').run('new');
    assert.equal((targetDb.prepare("SELECT id FROM notes WHERE body = 'new'").get() as {id: number}).id, 4);
    assert.ok(targetDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'notes_body'").get());
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('a rehearsal forgets the D1 checkpoints of the last one, and nothing else', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-rehearsal-'));
  try {
    for (const name of ['d1-al-ummah-now-cms-qa.json', 'd1-al-ummah-now-d1-qa.json', 'slurper-videos-qa.json', 'verified-data.json']) {
      writeFileSync(join(directory, name), '{}');
    }
    assert.equal(clearD1Checkpoints(directory), 2);
    assert.deepEqual(readdirSync(directory).sort(), ['slurper-videos-qa.json', 'verified-data.json']);
    assert.equal(clearD1Checkpoints(join(directory, 'missing')), 0);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('the target reset drops a referencing table before the table it references', async () => {
  const targetDb = new DatabaseSync(':memory:');
  targetDb.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE plans (id TEXT PRIMARY KEY);
    CREATE TABLE subscriptions (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES plans(id));
    CREATE VIEW plan_use AS SELECT plan_id, COUNT(*) AS n FROM subscriptions GROUP BY plan_id;
    INSERT INTO plans VALUES ('free'); INSERT INTO subscriptions VALUES ('s1', 'free');`);
  const target = fake(dst, {'dst-main': targetDb});
  const main = {kind: 'd1', name: 'al-ummah-now-d1-qa', id: 'src-main', policy: 'copy', refs: [], bindings: []} as Inventory['resources'][number];
  const lines: string[] = [];
  await resetTargetCopies(target, {...qaInventory, resources: [main]}, {...map, ids: {'src-main': 'dst-main'}}, line => lines.push(line));
  assert.deepEqual(targetDb.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all(), []);
  assert.match(lines[0], /Reset target D1 al-ummah-now-d1-qa \(3 objects dropped\)/);
});

test('a KV read returns nothing for a key that expired during the copy and waits out a fresh write', async () => {
  const now = Math.floor(Date.now() / 1000);
  const missing = () => Promise.reject(new Error('KV value read failed (HTTP 404)'));
  const waits: number[] = [];
  const delay = async (ms: number) => { waits.push(ms); };
  const path = 'accounts/a/storage/kv/namespaces/n';
  // Expired on the way: gone, not an error
  assert.equal(await kvRead({kvValue: missing} as never, path, {name: 'code:1', expiration: now - 1}, delay), undefined);
  assert.deepEqual(waits, []);
  // Written moments ago: read again until it shows
  let reads = 0;
  const lagging = {kvValue: () => ++reads < 3 ? missing() : Promise.resolve(new TextEncoder().encode('v').buffer)};
  assert.equal(Buffer.from((await kvRead(lagging as never, path, {name: 'k'}, delay))!).toString(), 'v');
  assert.equal(waits.length, 2);
  // Still missing, never expiring: the copy fails
  await assert.rejects(kvRead({kvValue: missing} as never, path, {name: 'k'}, delay), /HTTP 404/);
  // Other errors are not retried here
  await assert.rejects(kvRead({kvValue: () => Promise.reject(new Error('KV value read failed (HTTP 403)'))} as never, path, {name: 'k'}, delay), /HTTP 403/);
});
