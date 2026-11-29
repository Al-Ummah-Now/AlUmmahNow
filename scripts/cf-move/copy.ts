import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cloudflare, segment, sleep } from './cloudflare.ts';
import { readJson, writeJson } from './files.ts';
import type { Inventory, Resource } from './inventory.ts';
import type { IdMap } from './provision.ts';

type Credentials = { accessKeyId: string; secretAccessKey: string };
type Side = { account: string; credentials: Credentials };
type Sides = { source: Side; target: Side };

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error('Missing required environment variable ' + name);
  return value;
}

function r2Sides(source: Cloudflare, target: Cloudflare): Sides {
  return {
    source: {account: source.id, credentials: {accessKeyId: required('CF_MOVE_SOURCE_R2_KEY'), secretAccessKey: required('CF_MOVE_SOURCE_R2_SECRET')}},
    target: {account: target.id, credentials: {accessKeyId: required('CF_MOVE_TARGET_R2_KEY'), secretAccessKey: required('CF_MOVE_TARGET_R2_SECRET')}},
  };
}

function rcloneEnv(sides: Sides, r: Resource) {
  const result: NodeJS.ProcessEnv = {...process.env, RCLONE_CONFIG: '/dev/null'};
  for (const [role, side] of Object.entries(sides) as [string, Side][]) {
    const prefix = 'RCLONE_CONFIG_MOVE_' + role.toUpperCase() + '_';
    const jurisdiction = r.jurisdiction && r.jurisdiction !== 'default' ? '.' + r.jurisdiction : '';
    Object.assign(result, {
      [prefix + 'TYPE']: 's3',
      [prefix + 'PROVIDER']: 'Cloudflare',
      [prefix + 'REGION']: 'auto',
      [prefix + 'ENDPOINT']: `https://${side.account}${jurisdiction}.r2.cloudflarestorage.com`,
      [prefix + 'ACCESS_KEY_ID']: side.credentials.accessKeyId,
      [prefix + 'SECRET_ACCESS_KEY']: side.credentials.secretAccessKey,
    });
  }
  return result;
}

function rclone(args: string[], env: NodeJS.ProcessEnv) {
  try {
    return execFileSync('rclone', args, {env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 128 * 1024 * 1024});
  } catch {
    throw new Error(`rclone ${args[0]} failed. Check credentials, jurisdiction and runner capacity.`);
  }
}

async function sha256Object(path: string, env: NodeJS.ProcessEnv) {
  const child = spawn('rclone', ['cat', '--', path], {env, stdio: ['ignore', 'pipe', 'ignore']});
  const completed = new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new Error('Unable to start rclone')));
    child.once('close', code => code === 0 ? resolve() : reject(new Error('rclone object read failed')));
  });
  const hash = createHash('sha256');
  await Promise.all([completed, (async () => {
    for await (const chunk of child.stdout) hash.update(chunk);
  })()]);
  return hash.digest('hex');
}

type ObjectInfo = { Path: string; Size: number };
function listObjects(remote: string, env: NodeJS.ProcessEnv): ObjectInfo[] {
  return JSON.parse(rclone(['lsjson', '--recursive', '--files-only', '--', remote], env));
}

async function r2Verify(resource: Resource, sides: Sides, directory: string, repair: boolean) {
  const env = rcloneEnv(sides, resource);
  const source = 'move_source:' + resource.name;
  const target = 'move_target:' + resource.name;
  const sourceObjects = listObjects(source, env);
  const targetObjects = new Map(listObjects(target, env).map(object => [object.Path, object]));
  const evidence = [];
  let bytes = 0;
  for (const object of sourceObjects) {
    const from = source + '/' + object.Path;
    const to = target + '/' + object.Path;
    const sourceHash = await sha256Object(from, env);
    const existing = targetObjects.get(object.Path);
    let targetHash = existing?.Size === object.Size ? await sha256Object(to, env) : undefined;
    if (sourceHash !== targetHash && repair && resource.policy !== 'preserve') {
      rclone(['copyto', '--ignore-times', '--', from, to], env);
      const result = JSON.parse(rclone(['lsjson', '--stat', '--', to], env)) as ObjectInfo;
      if (result.Size !== object.Size) throw new Error('R2 target size mismatch in ' + resource.name);
      targetHash = await sha256Object(to, env);
    }
    if (sourceHash !== targetHash) throw new Error('R2 checksum mismatch in ' + resource.name);
    if (resource.policy === 'preserve') {
      evidence.push({objectKeySha256: createHash('sha256').update(object.Path).digest('hex'), size: object.Size, contentSha256: sourceHash});
    }
    bytes += object.Size;
    targetObjects.delete(object.Path);
  }
  if (targetObjects.size && resource.policy !== 'preserve') throw new Error('Extra R2 target objects require reconciliation in ' + resource.name);
  const summary = {bucket: resource.name, objects: sourceObjects.length, bytes, extraTargetObjects: targetObjects.size, verifiedAt: new Date().toISOString()};
  if (resource.policy === 'preserve') writeJson(join(directory, 'evidence-' + resource.name + '.json'), {...summary, evidence});
  return summary;
}

type SlurperJob = { id?: string; status?: string; source?: {bucket?: string}; target?: {bucket?: string} };
async function slurp(target: Cloudflare, sides: Sides, r: Resource, directory: string) {
  const path = target.account + '/slurper/jobs';
  const tracking = join(directory, 'slurper-' + r.name + '.json');
  let id: string;
  if (existsSync(tracking)) {
    id = readJson<{id: string}>(tracking).id;
  } else {
    const job = await target.write<SlurperJob>('POST', path, {
      overwrite: false,
      source: {vendor: 'r2', bucket: r.name, jurisdiction: r.jurisdiction, secret: sides.source.credentials},
      target: {vendor: 'r2', bucket: r.name, jurisdiction: r.jurisdiction, secret: sides.target.credentials},
    });
    if (!job?.id) throw new Error('Super Slurper response did not contain a job ID for ' + r.name);
    id = job.id;
    writeJson(tracking, {id});
  }
  for (let attempt = 0; attempt < 180; attempt++) {
    const job = await target.get<SlurperJob>(path + '/' + segment(id));
    if (job.source?.bucket !== r.name || job.target?.bucket !== r.name) throw new Error('Super Slurper job identity mismatch');
    if (job.status === 'completed') return;
    if (job.status === 'paused') throw new Error('Super Slurper job is paused for ' + r.name);
    if (['aborted', 'failed', 'error'].includes(job.status?.toLowerCase() ?? '')) throw new Error('Super Slurper job failed for ' + r.name);
    await sleep(20_000);
  }
  throw new Error('Super Slurper job is unfinished for ' + r.name + '. Resume with the same state directory.');
}

function bindingPath(cf: Cloudflare, id: string) {
  if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('Invalid KV namespace ID');
  return cf.account + '/storage/kv/namespaces/' + id;
}

type KvKey = { name: string; expiration?: number; metadata?: unknown };
function kvKeys(cf: Cloudflare, path: string) {
  return cf.list<KvKey>(path + '/keys', {limit: 1000}, undefined, true);
}
async function copyKv(source: Cloudflare, target: Cloudflare, sourceId: string, targetId: string) {
  const src = bindingPath(source, sourceId);
  const dst = bindingPath(target, targetId);
  const keys = await kvKeys(source, src);
  const wanted = new Set(keys.map(key => key.name));
  const deadline = Math.floor(Date.now() / 1000);
  for (let offset = 0; offset < keys.length; offset += 25) {
    const batch = [];
    for (const key of keys.slice(offset, offset + 25)) {
      if (key.expiration && key.expiration <= Math.max(deadline, Math.floor(Date.now() / 1000)) + 60) {
        throw new Error('A KV key is about to expire. Retry after expiration to preserve absolute TTLs.');
      }
      const value = await source.kvValue(src + '/values/' + segment(key.name));
      batch.push({key: key.name, value: Buffer.from(value).toString('base64'), base64: true,
        expiration: key.expiration, metadata: key.metadata});
    }
    await target.write('PUT', dst + '/bulk', batch);
  }
  const current = await kvKeys(target, dst);
  const actual = new Map(current.map(key => [key.name, key]));
  if (current.some(key => !wanted.has(key.name))) throw new Error('Extra target KV keys require reconciliation');
  for (const key of keys) {
    const stored = actual.get(key.name);
    if (!stored || stored.expiration !== key.expiration) throw new Error('Target KV key or expiration did not match');
    const suffix = '/values/' + segment(key.name);
    const [from, to] = await Promise.all([source.kvValue(src + suffix), target.kvValue(dst + suffix)]);
    if (!Buffer.from(from).equals(Buffer.from(to))) throw new Error('Target KV value failed verification');
  }
  return keys.length;
}

type QueryResult = { results: Record<string, unknown>[]; success: boolean };
async function rowCounts(cf: Cloudflare, id: string) {
  const path = cf.account + '/d1/database/' + segment(id) + '/query';
  const query = async (sql: string) => {
    const out = await cf.write<QueryResult[]>('POST', path, {sql});
    if (!out[0]?.success || !Array.isArray(out[0].results)) throw new Error('D1 query did not complete');
    return out[0].results;
  };
  const tables = await query("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '_cf_KV' ORDER BY name");
  const result: Record<string, number> = {};
  for (const row of tables) {
    const table = String(row.name);
    const [count] = await query('SELECT COUNT(*) AS n FROM "' + table.replaceAll('"', '""') + '"');
    if (!Number.isSafeInteger(count?.n)) throw new Error('Invalid D1 row count');
    result[table] = count.n as number;
  }
  return result;
}

function wrangler(args: string[], config: string, account: string, token: string) {
  try {
    execFileSync('pnpm', ['exec', 'wrangler', ...args, '--config', config], {
      env: {...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_SEND_METRICS: 'false'},
      stdio: 'ignore',
    });
  } catch {
    throw new Error(`Wrangler ${args.slice(0, 2).join(' ')} failed. Inspect runner configuration and database state.`);
  }
}

async function copyD1(r: Resource, source: Cloudflare, target: Cloudflare, map: IdMap, directory: string) {
  const id = r.id!;
  const targetId = map.ids[id];
  if (!targetId) throw new Error('Unmapped D1 database ' + r.name);
  const marker = join(directory, 'd1-' + r.name + '.json');
  const before = await rowCounts(source, id);
  const existing = await rowCounts(target, targetId);
  const same = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);
  if (existsSync(marker)) {
    const state = readJson<{source: object; verified: boolean}>(marker);
    if (state.verified && same(state.source, before) && same(existing, before)) return before;
    if (state.verified || Object.keys(existing).length || !same(state.source, before)) {
      throw new Error('D1 checkpoint no longer matches for ' + r.name);
    }
  }
  if (Object.keys(existing).length) throw new Error('Need an empty target D1 database for ' + r.name);
  const temp = mkdtempSync(join(tmpdir(), 'cf-move-d1-'));
  try {
    const configure = (side: string, account: string, databaseId: string) => {
      const path = join(temp, side + '.json');
      writeJson(path, {name: 'cf-move', account_id: account, d1_databases: [{binding: 'DB', database_name: r.name, database_id: databaseId}]});
      return path;
    };
    const src = configure('source', source.id, id);
    const dst = configure('target', target.id, targetId);
    const dump = join(temp, 'snapshot.sql');
    wrangler(['d1', 'export', r.name, '--remote', '--skip-confirmation', '--output', dump], src, source.id, required('CF_MOVE_SOURCE_API_TOKEN'));
    writeJson(marker, {source: before, verified: false});
    wrangler(['d1', 'execute', r.name, '--remote', '--yes', '--file', dump], dst, target.id, required('CF_MOVE_TARGET_API_TOKEN'));
    const after = await rowCounts(target, targetId);
    if (!same(after, before) || !same(await rowCounts(source, id), before)) {
      throw new Error('D1 row-count mismatch for ' + r.name);
    }
    writeJson(marker, {source: before, verified: true});
    return before;
  } finally {
    rmSync(temp, {recursive: true, force: true});
  }
}

export async function dataCopy(source: Cloudflare, target: Cloudflare, i: Inventory, map: IdMap,
  directory: string, options: {final: boolean; fallback: boolean}) {
  const sides = r2Sides(source, target);
  const verify = [];
  for (const r of i.resources) {
    if (r.kind === 'r2') {
      if (options.fallback) {
        rclone(['copy', '--ignore-existing', '--', 'move_source:' + r.name, 'move_target:' + r.name], rcloneEnv(sides, r));
      } else {
        await slurp(target, sides, r, directory);
      }
      verify.push(await r2Verify(r, sides, directory, options.final));
    }
    if (options.final && r.kind === 'd1' && r.policy === 'copy') {
      verify.push({database: r.name, tables: await copyD1(r, source, target, map, directory)});
    }
    if (options.final && r.kind === 'kv' && r.policy === 'copy') {
      verify.push({namespace: r.name, keys: await copyKv(source, target, r.id!, map.ids[r.id!])});
    }
  }
  writeJson(join(directory, 'verified-data.json'), {sourceAccount: source.id, targetAccount: target.id, env: i.env, final: options.final, verify});
}
