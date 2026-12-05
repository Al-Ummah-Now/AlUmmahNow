import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { ApiError, Cloudflare, segment, sleep } from './cloudflare.ts';
import { readJson, writeJson, writeText } from './files.ts';
import { S3, S3Error, deriveS3, r2Endpoint } from './s3.ts';
import { hours, mintAccountToken, r2Write, revokeToken, verifyToken } from './tokens.ts';

// Private migration state lives in an R2 bucket in the dedicated (target) account, so every step can run on a
// GitHub-hosted runner. Each job pulls the state into a temp directory under a lock, runs, and pushes the
// changes back (also on failure). The lock is an object with the run id and an expiry. GitHub's concurrency group
// already serialises the workflow; the lock also covers local runs and cancelled jobs.

export const stateBucket = 'al-ummah-now-cf-move-state';
const lockKey = 'lock.json';
const prefix = 'state/';
export const lockTtlMs = 7 * 60 * 60 * 1000;

export type LockOwner = { run: string; step: string; env: string; acquiredAt: string; expiresAt: string };
type Meta = { files: Record<string, string>; owner: LockOwner };

export async function ensureStateBucket(target: Cloudflare) {
  const path = target.account + '/r2/buckets/' + segment(stateBucket);
  if (!await target.optional(path)) await target.write('POST', target.account + '/r2/buckets', {name: stateBucket});
  // The bucket must never be public.
  const managed = await target.optional<{enabled?: boolean}>(path + '/domains/managed');
  const custom = await target.optional<{domains?: unknown[]}>(path + '/domains/custom');
  if (managed?.enabled || custom?.domains?.length) throw new Error('The migration state bucket must not have a public domain');
}

/**
 * S3 client for the state bucket. Keys are derived from the target token (it holds R2 write). If R2 does not accept
 * them, a short-lived Workers R2 Storage Write token is minted for this process and revoked by close().
 */
export async function stateClient(target: Cloudflare, token: string, run: string, mask: (value: string) => void,
  request = fetch, delay = sleep) {
  const info = await verifyToken(target);
  const derived = deriveS3({id: info.id, value: token});
  mask(derived.secretAccessKey);
  const direct = new S3(r2Endpoint(target.id), derived, request, delay);
  try {
    await direct.list(stateBucket, '', 1);
    return {s3: direct, close: async () => {}};
  } catch (error) {
    if (!(error instanceof S3Error) || ![401, 403].includes(error.status)) throw error;
  }
  let id: string | undefined;
  const minted = await mintAccountToken(target, {name: 'cf-move-state-' + run, groups: [r2Write], lifetimeMs: hours(1)}, created => void (id = created), mask);
  const keys = deriveS3(minted);
  mask(keys.secretAccessKey);
  const s3 = new S3(r2Endpoint(target.id), keys, request, delay);
  for (let attempt = 0; ; attempt++) {
    try {
      await s3.list(stateBucket, '', 1);
      break;
    } catch (error) {
      if (!(error instanceof S3Error) || ![401, 403].includes(error.status) || attempt === 11) {
        await revokeToken(target, minted.id).catch(() => {});
        throw error;
      }
      await delay(5_000);
    }
  }
  return {s3, close: () => revokeToken(target, id ?? minted.id)};
}

function walk(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, {withFileTypes: true}).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return walk(path);
    return entry.isFile() && !entry.name.endsWith('.tmp') ? [path] : [];
  });
}
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const toKey = (directory: string, path: string) => relative(directory, path).split(sep).join('/');

async function acquire(s3: S3, owner: LockOwner, now: () => number) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await s3.get(stateBucket, lockKey);
    if (current) {
      const holder = JSON.parse(current.body.toString('utf8')) as LockOwner;
      if (holder.run === owner.run) return;
      if (Date.parse(holder.expiresAt) > now()) {
        throw new Error(`Migration state is locked by run ${holder.run} (${holder.step} ${holder.env}) until ${holder.expiresAt}`);
      }
    }
    const body = JSON.stringify(owner);
    const written = await s3.put(stateBucket, lockKey, body, current ? {'If-Match': current.etag} : {'If-None-Match': '*'});
    // Read back as well, in case a conditional header was not honoured.
    const check = written === undefined ? undefined : await s3.get(stateBucket, lockKey);
    if (check && (JSON.parse(check.body.toString('utf8')) as LockOwner).run === owner.run) return;
  }
  throw new Error('Could not acquire the migration state lock');
}

export async function release(s3: S3, run: string) {
  const current = await s3.get(stateBucket, lockKey);
  if (current && (JSON.parse(current.body.toString('utf8')) as LockOwner).run === run) await s3.delete(stateBucket, lockKey);
}

/** Locks the state, then downloads it into `directory`. Records what was pulled in `metaPath` for the push. */
export async function pullState(s3: S3, directory: string, metaPath: string, who: {run: string; step: string; env: string},
  now = Date.now) {
  const owner: LockOwner = {...who, acquiredAt: new Date(now()).toISOString(), expiresAt: new Date(now() + lockTtlMs).toISOString()};
  await acquire(s3, owner, now);
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const files: Record<string, string> = {};
  for (const object of await s3.list(stateBucket, prefix)) {
    const key = object.key.slice(prefix.length);
    if (!key || key.split('/').some(part => part === '..' || part === '' || part === '.')) throw new Error('Unexpected state object key');
    const data = await s3.get(stateBucket, object.key);
    if (!data) continue;
    const path = join(directory, ...key.split('/'));
    mkdirSync(dirname(path), {recursive: true, mode: 0o700});
    writeText(path, data.body.toString('utf8'));
    files[key] = sha(data.body);
  }
  writeJson(metaPath, {files, owner} satisfies Meta);
  return Object.keys(files).length;
}

/**
 * Downloads the state into `directory` without the lock, for a read-only side job that runs next to a step holding
 * it. Nothing read this way may be pushed back.
 */
export async function readState(s3: S3, directory: string) {
  mkdirSync(directory, {recursive: true, mode: 0o700});
  let count = 0;
  for (const object of await s3.list(stateBucket, prefix)) {
    const key = object.key.slice(prefix.length);
    if (!key || key.split('/').some(part => part === '..' || part === '' || part === '.')) throw new Error('Unexpected state object key');
    const data = await s3.get(stateBucket, object.key);
    if (!data) continue;
    const path = join(directory, ...key.split('/'));
    mkdirSync(dirname(path), {recursive: true, mode: 0o700});
    writeText(path, data.body.toString('utf8'));
    count++;
  }
  return count;
}

/** Uploads new and changed files, deletes files removed locally, then releases the lock. */
export async function pushState(s3: S3, directory: string, metaPath: string) {
  const meta = readJson<Meta>(metaPath);
  const seen = new Set<string>();
  let changed = 0;
  for (const path of walk(directory)) {
    const key = toKey(directory, path);
    seen.add(key);
    const data = readFileSync(path);
    if (meta.files[key] === sha(data)) continue;
    await s3.put(stateBucket, prefix + key, data);
    changed++;
  }
  let removed = 0;
  for (const key of Object.keys(meta.files)) {
    if (seen.has(key)) continue;
    await s3.delete(stateBucket, prefix + key);
    removed++;
  }
  await release(s3, meta.owner.run);
  rmSync(metaPath, {force: true});
  return {changed, removed};
}

// Source account record. Before the CI credential flip, CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID are the source.
// The first state write records the source account id and the verified token id. Later runs read the account from
// state; CF_MOVE_SOURCE_* are optional overrides only.

export type SourceRecord = { version: 1; account: string; tokenId: string; recordedAt: string; flip?: {at: string} };
export const sourcePath = (directory: string) => join(directory, 'source.json');

export type Env = Record<string, string | undefined>;
export async function resolveSource(directory: string, targetAccount: string, env: Env = process.env,
  make = (account: string, token: string) => new Cloudflare(account, token)) {
  const recorded = existsSync(sourcePath(directory)) ? readJson<SourceRecord>(sourcePath(directory)) : undefined;
  const ciAccount = env.CLOUDFLARE_ACCOUNT_ID;
  const ciToken = env.CLOUDFLARE_API_TOKEN;
  const overrideAccount = env.CF_MOVE_SOURCE_ACCOUNT_ID;
  const overrideToken = env.CF_MOVE_SOURCE_API_TOKEN;
  let account: string;
  let token: string | undefined;
  if (recorded) {
    account = recorded.account;
    if (overrideAccount && overrideAccount !== account) throw new Error('CF_MOVE_SOURCE_ACCOUNT_ID differs from the recorded source account');
    // After the CI switch CF_MOVE_SOURCE_ACCOUNT_ID names the source, and the CI token serves it too when it covers both
    // accounts (the source added to its account resources). CF_MOVE_SOURCE_API_TOKEN still wins.
    token = overrideToken || (ciAccount === account || overrideAccount === account ? ciToken : undefined);
    if (!token) {
      throw new Error('CLOUDFLARE_ACCOUNT_ID no longer points at the recorded source account (the CI credentials were switched). ' +
        'Set CF_MOVE_SOURCE_ACCOUNT_ID to the source account and give the CI token access to it, or set CF_MOVE_SOURCE_API_TOKEN.');
    }
  } else {
    account = overrideAccount || ciAccount || '';
    token = overrideToken || ciToken;
    if (!account || !token) throw new Error('Configure CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN for the source account');
  }
  if (account === targetAccount) throw new Error('Source and target accounts are the same; the source cannot be resolved from CI credentials');
  const client = make(account, token);
  const info = await verifyToken(client);
  if (recorded && !overrideToken && ciAccount !== account) {
    // The CI token now belongs to the target. A token that verifies but cannot read the source would fail every step
    // later with a bare 403; say what is missing here instead.
    await client.get(client.account + '/workers/scripts').catch(error => {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        throw new Error('The CI token cannot read the source account ' + account + ': add that account to its account resources ' +
          '(the token must cover both accounts), or set CF_MOVE_SOURCE_API_TOKEN.');
      }
      throw error;
    });
  }
  if (!recorded) {
    writeJson(sourcePath(directory), {version: 1, account, tokenId: info.id, recordedAt: new Date().toISOString()} satisfies SourceRecord);
  }
  return {account, token, tokenId: info.id, client, recorded: Boolean(recorded)};
}

/**
 * Fresh mode (QA and stage only, `CF_MOVE_FRESH`): the environment comes up empty in the target and the old account
 * is never read. The recorded source account id still ties the snapshot to its account; any call to it fails.
 */
export function freshSource(directory: string) {
  if (!existsSync(sourcePath(directory))) throw new Error('Fresh mode needs the source account recorded in the state');
  const {account, tokenId} = readJson<SourceRecord>(sourcePath(directory));
  return {account, token: 'fresh-mode-no-source', tokenId, client: new NoSource(account, 'fresh-mode-no-source'), recorded: true};
}

/** The source client of fresh mode: every call fails before anything is sent. */
class NoSource extends Cloudflare {
  override async call<T>(method: string, path: string): Promise<T> {
    throw new Error(`Fresh mode: ${method} ${path} would call the old account, which a fresh QA or stage never reads`);
  }
  override async kvValue(path: string): Promise<never> {
    return this.call('GET', path);
  }
}

/**
 * The account the relay deploys into: CF_MOVE_SOURCE_ACCOUNT_ID after the CI credential switch, CLOUDFLARE_ACCOUNT_ID
 * before it. It must be the recorded source account.
 */
export function deployAccount(env: Env = process.env) {
  return env.CF_MOVE_SOURCE_ACCOUNT_ID || env.CLOUDFLARE_ACCOUNT_ID;
}

/** The deploy account (deployAccount) must be the recorded source account, e.g. for the relay. */
export function assertDeployIsSource(directory: string, account: string | undefined) {
  const recorded = readJson<SourceRecord>(sourcePath(directory));
  if (!account || account !== recorded.account) {
    throw new Error('The deploy account must be the recorded source account: set CF_MOVE_SOURCE_ACCOUNT_ID to it after the CI credential switch.');
  }
}

export const metaFile = (base: string) => join(base, 'state-meta.json');
export const exists = (path: string) => existsSync(path) && statSync(path).isFile();
