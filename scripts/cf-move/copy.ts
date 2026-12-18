import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError, Cloudflare, segment, sleep } from './cloudflare.ts';
import { readJson, writeJson } from './files.ts';
import type { Item } from './discovery.ts';
import type { Inventory, Resource } from './inventory.ts';
import type { IdMap } from './provision.ts';
import { S3, S3Error, deriveS3, r2Endpoint, transient, type S3Credentials, type S3Object } from './s3.ts';
import { hours, mintAccountToken, r2Read, r2Write, revokeToken, verifyToken } from './tokens.ts';

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error('Missing required environment variable ' + name);
  return value;
}

type Log = (line: string) => void;
type Mask = (value: string) => void;
export const actionsMask: Mask = value => {
  if (process.env.GITHUB_ACTIONS === 'true') process.stdout.write('::add-mask::' + value + '\n');
};

export type R2Access = {
  source: S3Credentials; target: S3Credentials; notes: string[]; release(): Promise<void>;
  /** API client on the minted Workers R2 Storage Write token, for Super Slurper calls (absent with an override). */
  targetApi?: Cloudflare;
};

async function probe(credentials: S3Credentials, account: string, bucket: string, jurisdiction?: string, delay = sleep) {
  const s3 = new S3(r2Endpoint(account, jurisdiction), credentials);
  // A freshly minted token can take a few seconds to reach R2.
  for (let attempt = 0; ; attempt++) {
    try {
      await s3.list(bucket, '', 1);
      return;
    } catch (error) {
      if (!(error instanceof S3Error) || ![401, 403].includes(error.status) || attempt === 11) throw error;
      await delay(5_000);
    }
  }
}

/**
 * R2 S3 credentials without asking anyone for keys (Cloudflare documents token id + SHA-256 of the value as S3
 * credentials). Target: a short-lived account token with Workers R2 Storage Write on the new account, minted with
 * the target token. Source: a short-lived read-only token minted from the source token when it can mint, else
 * keys derived from the source token itself when it holds R2 read. Explicit CF_MOVE_*_R2_* secrets override.
 * Minted tokens are revoked by release(). Nothing here is logged.
 */
export async function r2Access(source: Cloudflare, sourceToken: string, target: Cloudflare, run: string,
  probes: {source: Resource; target: Resource}, mask: Mask = actionsMask, lifetimeMs = hours(7)): Promise<R2Access> {
  const minted: {cf: Cloudflare; id: string}[] = [];
  const notes: string[] = [];
  const release = async () => {
    const failed: string[] = [];
    for (const {cf, id} of minted.splice(0)) await revokeToken(cf, id).catch(() => failed.push(id));
    if (failed.length) throw new Error('Could not revoke minted R2 tokens ' + failed.join(', ') + '. Delete them in the dashboard.');
  };
  try {
    let targetKeys: S3Credentials;
    let targetApi: Cloudflare | undefined;
    if (process.env.CF_MOVE_TARGET_R2_KEY && process.env.CF_MOVE_TARGET_R2_SECRET) {
      targetKeys = {accessKeyId: process.env.CF_MOVE_TARGET_R2_KEY, secretAccessKey: process.env.CF_MOVE_TARGET_R2_SECRET};
      notes.push('target R2 keys: CF_MOVE_TARGET_R2_* override');
    } else {
      const token = await mintAccountToken(target, {name: 'cf-move-r2-target-' + run, groups: [r2Write], lifetimeMs},
        id => minted.push({cf: target, id}), mask);
      targetKeys = deriveS3(token);
      targetApi = target.withToken(token.value, false);
      mask(targetKeys.secretAccessKey);
      notes.push('target R2 keys: derived from a minted Workers R2 Storage Write token (revoked at step end)');
    }
    let sourceKeys: S3Credentials | undefined;
    if (process.env.CF_MOVE_SOURCE_R2_KEY && process.env.CF_MOVE_SOURCE_R2_SECRET) {
      sourceKeys = {accessKeyId: process.env.CF_MOVE_SOURCE_R2_KEY, secretAccessKey: process.env.CF_MOVE_SOURCE_R2_SECRET};
      notes.push('source R2 keys: CF_MOVE_SOURCE_R2_* override');
    }
    let mintError = '';
    if (!sourceKeys) {
      try {
        const token = await mintAccountToken(source, {name: 'cf-move-r2-source-read-' + run, groups: [r2Read], lifetimeMs},
          id => minted.push({cf: source, id}), mask);
        sourceKeys = deriveS3(token);
        mask(sourceKeys.secretAccessKey);
        notes.push('source R2 keys: derived from a minted read-only Workers R2 Storage Read token (revoked at step end)');
      } catch (error) {
        mintError = error instanceof Error ? error.message : 'unknown';
      }
    }
    if (!sourceKeys) {
      const info = await verifyToken(source);
      const derived = deriveS3({id: info.id, value: sourceToken});
      mask(derived.secretAccessKey);
      try {
        await probe(derived, source.id, probes.source.name, probes.source.jurisdiction);
      } catch (error) {
        throw new Error('No source R2 access. CLOUDFLARE_API_TOKEN needs "Workers R2 Storage Read" on the source account, ' +
          'or "Account API Tokens Edit" so the run can mint a read-only token. Mint attempt: ' + mintError +
          ' Probe: ' + (error instanceof Error ? error.message : 'failed'));
      }
      sourceKeys = derived;
      notes.push('source R2 keys: derived from CLOUDFLARE_API_TOKEN (it could not mint a read-only token)');
    }
    await probe(sourceKeys, source.id, probes.source.name, probes.source.jurisdiction);
    await probe(targetKeys, target.id, probes.target.name, probes.target.jurisdiction);
    return {source: sourceKeys, target: targetKeys, notes, release, targetApi};
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
}

function rcloneEnv(access: R2Access, accounts: {source: string; target: string}, r: Resource) {
  const result: NodeJS.ProcessEnv = {...process.env, RCLONE_CONFIG: '/dev/null'};
  for (const role of ['source', 'target'] as const) {
    const prefix = 'RCLONE_CONFIG_MOVE_' + role.toUpperCase() + '_';
    Object.assign(result, {
      [prefix + 'TYPE']: 's3', [prefix + 'PROVIDER']: 'Cloudflare', [prefix + 'REGION']: 'auto',
      [prefix + 'ENDPOINT']: r2Endpoint(accounts[role], r.jurisdiction),
      [prefix + 'ACCESS_KEY_ID']: access[role].accessKeyId, [prefix + 'SECRET_ACCESS_KEY']: access[role].secretAccessKey,
    });
  }
  return result;
}

/**
 * Diagnostic only: copies one object with rclone at -vv and prints the request and response headers (rclone redacts
 * Authorization), so a refused upload shows exactly what R2 did not accept. It never decides the copy: copyBucket
 * copies (or re-copies) the object byte for byte right after.
 */
export function rcloneProbe(r: Resource, key: string, access: R2Access, accounts: {source: string; target: string}, log: Log) {
  const result = spawnSync('rclone', ['copyto', '-vv', '--dump', 'headers', '--retries', '1', '--low-level-retries', '1',
    '--contimeout', '5s', '--timeout', '15s', '--', `move_source:${r.name}/${key}`, `move_target:${r.name}/${key}`],
  {env: rcloneEnv(access, accounts, r), encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024});
  if (result.error && (result.error as NodeJS.ErrnoException).code === 'ENOENT') return;
  const lines = `${result.stdout ?? ''}${result.stderr ?? ''}`.split('\n')
    .filter(line => line.trim() && !/authorization|x-amz-security-token|secret|access_key/i.test(line));
  log(`rclone probe: ${r.name}/${key} (exit ${result.status ?? 'timeout'}), ${lines.length} log lines:`);
  for (const line of lines.slice(-80)) log('  ' + line.replace(/^\S+ \S+ /, ''));
}

const plainMd5 = /^[a-f0-9]{32}$/i;

/**
 * A target copy is stale when it is missing, a different size, older than the source object (rewritten since it was
 * copied, possibly at the same size), or has a different plain MD5 ETag. Multipart ETags ("…-N") are not compared:
 * they depend on part sizes, not only bytes.
 */
export function stale(object: S3Object, copy: S3Object | undefined) {
  if (!copy || copy.size !== object.size) return true;
  if (Date.parse(object.lastModified) > Date.parse(copy.lastModified)) return true;
  return plainMd5.test(object.etag) && plainMd5.test(copy.etag) && object.etag.toLowerCase() !== copy.etag.toLowerCase();
}

export type BucketCopy = {bucket: string; objects: number; sourceBytes: number; present: number; copied: number; bytes: number; vanished: number;
  seconds: number};
export type CopyWatch = {stallMs?: number; listStallMs?: number; tickMs?: number; now?: () => number; concurrency?: number;
  probe?: (key: string) => void;
  /** Progress lines: one after the listings, then one every `progressMs` (a minute) while objects copy. */
  log?: Log; progressMs?: number;
  /** Narrows the copy to the stale objects it accepts: one shard of the keys, or keys the target lacks. */
  select?: (object: S3Object, copy: S3Object | undefined) => boolean};

/**
 * Copies, byte for byte, every source object the target lacks or holds at a different size. Never deletes anything.
 * A watchdog fails the bucket when nothing moves (no listing page, no streamed bytes, no finished object) for
 * `stallMs` (10 s; 60 s while listing, one page at a time: rehearsal 46711240554 failed on one slow page of the
 * 1.56 million-key messages bucket after 10 minutes of listing), and any non-transient error (501 or another 4xx, or a transient one still failing after its two
 * quick retries) fails it at once, with the bucket, the key and R2's answer.
 */
export async function copyBucket(r: Resource, access: Pick<R2Access, 'source' | 'target'>, accounts: {source: string; target: string},
  make: MakeS3 = defaultS3, watch: CopyWatch = {}): Promise<BucketCopy> {
  const now = watch.now ?? Date.now;
  const stallMs = watch.stallMs ?? 10_000;
  const listStallMs = Math.max(stallMs, watch.listStallMs ?? 60_000);
  let listing = true;
  const src = make(r2Endpoint(accounts.source, r.jurisdiction), access.source);
  const dst = make(r2Endpoint(accounts.target, r.jurisdiction), access.target);
  const started = now();
  let last = started;
  let sample = '';
  let stopped: Error | undefined;
  const tick = () => void (last = now());
  let timer: ReturnType<typeof setInterval> | undefined;
  let progress: ReturnType<typeof setInterval> | undefined;
  const watchdog = new Promise<never>((_, reject) => {
    timer = setInterval(() => {
      const limit = listing ? listStallMs : stallMs;
      if (stopped || now() - last <= limit) return;
      stopped = new Error(`R2 copy stalled: ${r.name} made no progress for ${limit / 1000} s` +
        ` (sample key: ${sample || 'none, still listing'}).`);
      reject(stopped);
    }, watch.tickMs ?? 1000);
  });
  const work = (async () => {
    const present = new Map((await dst.list(r.name, '', Infinity, tick)).map(object => [object.key, object]));
    const objects = await src.list(r.name, '', Infinity, tick);
    listing = false;
    tick();
    const wanted = objects.filter(object => stale(object, present.get(object.key)) && (watch.select?.(object, present.get(object.key)) ?? true));
    const wantedBytes = wanted.reduce((sum, object) => sum + object.size, 0);
    watch.log?.(`R2 ${r.name}: ${objects.length} objects at the source, ${present.size} in the target; ${wanted.length} to copy (${formatBytes(wantedBytes)}).`);
    if (wanted.length && watch.probe) {
      last = Infinity;
      try {
        watch.probe(wanted[0].key);
      } finally {
        last = now();
      }
    }
    let bytes = 0;
    let copied = 0;
    let vanished = 0;
    // Bytes streamed so far, including objects still in flight: a bucket of a few huge objects shows movement too.
    let streamed = 0;
    const onBytes = (count: number) => {
      streamed += count;
      tick();
    };
    const copyStarted = now();
    progress = wanted.length && watch.log ? setInterval(() => watch.log!(`R2 ${r.name}: copying, ${copied} of ${wanted.length} objects done, ` +
      `${formatBytes(streamed)} of ${formatBytes(wantedBytes)} streamed, ${perHour(streamed, (now() - copyStarted) / 1000)}.`), watch.progressMs ?? 60_000) : undefined;
    await pool(wanted, watch.concurrency ?? 64, async object => {
      if (stopped) return;
      sample = object.key;
      try {
        // Read the result before adding: `bytes += await …` would add to a stale total under concurrency.
        const written = await src.copyTo(dst, r.name, object.key, onBytes);
        bytes += written;
      } catch (error) {
        // The source is live in the initial pass: an object deleted after the listing is gone, not a copy failure.
        // Verification relists both sides, so nothing is lost by skipping it here.
        if (error instanceof S3Error && error.status === 404 && error.operation.startsWith('GET ')) {
          vanished++;
          tick();
          return;
        }
        const reason = error instanceof Error ? error.message : String(error);
        stopped ??= new Error(`R2 copy failed: ${r.name} key ${object.key}: ${reason}` + (transient(error) ? ' (after retries)' : ''));
        throw stopped;
      }
      copied++;
      tick();
    });
    return {bucket: r.name, objects: objects.length, sourceBytes: objects.reduce((sum, object) => sum + object.size, 0),
      present: objects.length - wanted.length, copied, bytes, vanished, seconds: (now() - started) / 1000};
  })();
  work.catch(() => {});
  try {
    return await Promise.race([work, watchdog]);
  } finally {
    clearInterval(timer);
    clearInterval(progress);
    stopped ??= new Error('stopped');
  }
}

export const formatBytes = (bytes: number) => bytes >= 1e9 ? (bytes / 1e9).toFixed(2) + ' GB' : bytes >= 1e6 ? (bytes / 1e6).toFixed(1) + ' MB'
  : bytes >= 1e3 ? (bytes / 1e3).toFixed(1) + ' kB' : bytes + ' B';
export const perHour = (bytes: number, seconds: number) => seconds > 0 ? (bytes / 1e9 / (seconds / 3600)).toFixed(2) + ' GB/h' : 'n/a';

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(size, items.length)}, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

export type BucketReport = {
  bucket: string; objects: number; bytes: number; verified: number; verifiedBytes: number; verifiedByEtag: number;
  newerThanCopy: number; changedSinceCopy: number; mismatched: number; missing: number; extraTargetObjects: number; removedTargetObjects: number; verifiedAt: string;
};

/**
 * Compares every source object with the target by size and streamed SHA-256. In the final pass (source frozen)
 * every object must match, and mismatches are repaired once. In the initial pass the source is live: objects
 * written after the copy started are counted, not failed; anything older that is missing or different fails.
 */
export const verifyProgressMs = 60_000;

export async function r2Verify(resource: Resource, access: R2Access, accounts: {source: string; target: string}, directory: string,
  options: {final: boolean; copyStartedAt: string}, log: Log, make: MakeS3 = defaultS3): Promise<BucketReport> {
  const src = make(r2Endpoint(accounts.source, resource.jurisdiction), access.source);
  const dst = make(r2Endpoint(accounts.target, resource.jurisdiction), access.target);
  const sourceObjects = await src.list(resource.name);
  const targetObjects = new Map((await dst.list(resource.name)).map(object => [object.key, object]));
  const started = Date.parse(options.copyStartedAt);
  const report: BucketReport = {
    bucket: resource.name, objects: sourceObjects.length, bytes: 0, verified: 0, verifiedBytes: 0, verifiedByEtag: 0, newerThanCopy: 0,
    changedSinceCopy: 0, mismatched: 0, missing: 0, extraTargetObjects: 0, removedTargetObjects: 0, verifiedAt: '',
  };
  const evidence: {objectKeySha256: string; size: number; contentSha256: string}[] = [];
  const failures: string[] = [];
  const recent = (object: S3Object) => Date.parse(object.lastModified) >= started - 60_000;
  let checked = 0;
  const progress = setInterval(() => log(`R2 ${resource.name}: verifying, ${checked} of ${sourceObjects.length} objects checked.`), verifyProgressMs);
  try {
    await pool(sourceObjects, 64, async object => {
      report.bytes += object.size;
      const existing = targetObjects.get(object.key);
      targetObjects.delete(object.key);
      checked++;
      // R2's ETag for a single-part object is the MD5 of its stored bytes, and the runner copy writes single parts.
      // Equal plain MD5 ETags and sizes verify the bytes from the listings alone. Evidence buckets always stream
      // SHA-256 (their evidence record needs it), as do multipart sources ("…-N" ETags) and any ETag difference.
      if (existing && resource.policy !== 'preserve' && plainMd5.test(object.etag) && existing.etag.toLowerCase() === object.etag.toLowerCase() &&
        existing.size === object.size) {
        report.verified++;
        report.verifiedByEtag++;
        report.verifiedBytes += object.size;
        return;
      }
      if (!existing) {
        if (!options.final && recent(object)) {
          report.newerThanCopy++;
          return;
        }
        if (options.final && resource.policy !== 'preserve') {
          await src.copyTo(dst, resource.name, object.key);
        } else {
          report.missing++;
          failures.push('missing');
          return;
        }
      }
      let from: {sha256: string; size: number};
      let to: {sha256: string; size: number};
      try {
        [from, to] = await Promise.all([src.sha256(resource.name, object.key), dst.sha256(resource.name, object.key)]);
      } catch (error) {
        // Live source (initial pass): an object deleted since the listing counts as changed since the copy started.
        if (!options.final && error instanceof S3Error && error.status === 404) {
          report.changedSinceCopy++;
          return;
        }
        throw error;
      }
      if (from.sha256 === to.sha256 && from.size === to.size) {
        report.verified++;
        report.verifiedBytes += from.size;
        if (resource.policy === 'preserve') {
          evidence.push({objectKeySha256: createHash('sha256').update(object.key).digest('hex'), size: from.size, contentSha256: from.sha256});
        }
        return;
      }
      if (!options.final && recent(object)) {
        report.changedSinceCopy++;
        return;
      }
      if (options.final && resource.policy !== 'preserve') {
        await src.copyTo(dst, resource.name, object.key);
        const again = await dst.sha256(resource.name, object.key);
        if (again.sha256 === from.sha256 && again.size === from.size) {
          report.verified++;
          report.verifiedBytes += from.size;
          return;
        }
      }
      report.mismatched++;
      failures.push('mismatch');
    });
  } finally {
    clearInterval(progress);
  }
  report.extraTargetObjects = targetObjects.size;
  report.verifiedAt = new Date().toISOString();
  if (resource.policy === 'preserve') writeJson(join(directory, 'evidence-' + resource.name + '.json'), {...report, evidence});
  log(`R2 ${resource.name}: ${report.verified}/${report.objects} objects verified (${report.verifiedBytes} bytes;` +
    ` ${report.verifiedByEtag} by MD5 ETag, ${report.verified - report.verifiedByEtag} by SHA-256)` +
    (report.newerThanCopy || report.changedSinceCopy ? `, ${report.newerThanCopy} new and ${report.changedSinceCopy} changed since the copy started` : '') +
    (report.extraTargetObjects ? `, ${report.extraTargetObjects} extra in target` : '') +
    (failures.length ? `, ${report.missing} missing and ${report.mismatched} mismatched` : '') + '.');
  if (failures.length) throw new Error(`R2 verification failed for ${resource.name}: ${report.missing} missing, ${report.mismatched} mismatched`);
  if (options.final && report.extraTargetObjects && resource.policy !== 'preserve') {
    // Final pass, source frozen: target-only objects were deleted at the source after their copy (lifecycle expiry,
    // app deletes). Remove them from the NEW account's bucket so it mirrors the source. Evidence buckets never get
    // here, and the source is never written: `dst` holds only the target account's keys and endpoint.
    if (accounts.target === accounts.source) throw new Error('Refusing to remove objects: target and source accounts are the same');
    await pool([...targetObjects.keys()], 32, async key => {
      await dst.delete(resource.name, key);
      report.removedTargetObjects++;
    });
    log(`R2 ${resource.name}: removed ${report.removedTargetObjects} target-only objects from the new account (deleted at the source).`);
  }
  return report;
}

type SlurperJob = { id?: string; status?: string; source?: {bucket?: string}; target?: {bucket?: string} };
type Tracking = { id: string; startedAt: string };
type SlurperProgress = { objects?: number; transferredObjects?: number; skippedObjects?: number; failedObjects?: number; status?: string };
/** Progress lines per job in the log, and how long a job may sit with no object handled before the step fails. */
export const progressEveryMs = 5 * 60_000;
export const stallMs = 20 * 60_000;

/** Starts (or resumes) one Super Slurper job per non-empty bucket, all in parallel, and waits for all of them. */
export async function slurpAll(target: Cloudflare, access: R2Access, sourceAccount: string, buckets: Resource[], directory: string,
  log: Log, deadline: number, delay = sleep, clock = Date.now) {
  const path = target.account + '/slurper/jobs';
  const jobs = new Map<string, Tracking>();
  for (const r of buckets) {
    const tracking = join(directory, 'slurper-' + r.name + '.json');
    let state = existsSync(tracking) ? readJson<Tracking>(tracking) : undefined;
    if (state) {
      const job = await target.get<SlurperJob>(path + '/' + segment(state.id)).catch(() => undefined);
      // A job that stopped (for example when its run credentials were revoked) is replaced; overwrite=false skips copied objects.
      if (!job || ['aborted', 'failed', 'error', 'paused'].includes(job.status?.toLowerCase() ?? '')) state = undefined;
    }
    if (!state) {
      const startedAt = new Date().toISOString();
      const job = await target.write<SlurperJob>('POST', path, {
        overwrite: false,
        source: {vendor: 's3', bucket: r.name, endpoint: r2Endpoint(sourceAccount, r.jurisdiction), region: 'auto',
          secret: access.source},
        target: {vendor: 'r2', bucket: r.name, ...(r.jurisdiction ? {jurisdiction: r.jurisdiction} : {}), secret: access.target},
      });
      if (!job?.id) throw new Error('Super Slurper response did not contain a job ID for ' + r.name);
      state = {id: job.id, startedAt};
      writeJson(tracking, state);
    }
    jobs.set(r.name, state);
  }
  log(`Super Slurper: ${jobs.size} jobs running.`);
  const open = new Set(jobs.keys());
  const progress = new Map<string, {count: number; changedAt: number}>();
  let lastReport = 0;
  while (open.size) {
    const report = clock() - lastReport >= progressEveryMs;
    if (report) lastReport = clock();
    for (const name of [...open]) {
      const id = jobs.get(name)!.id;
      const job = await target.get<SlurperJob>(path + '/' + segment(id));
      if (job.target?.bucket && job.target.bucket !== name) throw new Error('Super Slurper job identity mismatch');
      const status = job.status?.toLowerCase() ?? '';
      if (status === 'completed') {
        open.delete(name);
        log(`Super Slurper: ${name} completed.`);
        continue;
      } else if (['aborted', 'failed', 'error', 'paused'].includes(status)) {
        throw new Error(`Super Slurper job ${status} for ${name}`);
      }
      const counts = await target.get<SlurperProgress>(path + '/' + segment(id) + '/progress').catch(() => undefined);
      const done = counts ? (counts.transferredObjects ?? 0) + (counts.skippedObjects ?? 0) + (counts.failedObjects ?? 0) : -1;
      const seen = progress.get(name);
      if (!seen || seen.count !== done) progress.set(name, {count: done, changedAt: clock()});
      if (report) {
        log(`Super Slurper: ${name} ${status || 'unknown'}, ` + (counts
          ? `${counts.transferredObjects ?? 0} transferred, ${counts.skippedObjects ?? 0} skipped, ${counts.failedObjects ?? 0} failed of ${counts.objects ?? '?'} objects`
          : 'progress unavailable'));
      }
      const since = progress.get(name)!.changedAt;
      if (clock() - since > stallMs) {
        throw new Error(`Super Slurper job for ${name} made no progress for ${Math.round(stallMs / 60_000)} minutes (status ${status || 'unknown'}, ` +
          `${counts ? `${done} of ${counts.objects ?? '?'} objects handled` : 'progress unavailable'}). Check the source endpoint, keys and jurisdiction, then rerun data-copy.`);
      }
    }
    if (!open.size) break;
    if (clock() > deadline) {
      throw new Error('Super Slurper is still copying ' + [...open].join(', ') + '. Rerun data-copy to resume.');
    }
    await delay(30_000);
  }
  return jobs;
}

function bindingPath(cf: Cloudflare, id: string) {
  if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('Invalid KV namespace ID');
  return cf.account + '/storage/kv/namespaces/' + id;
}

type KvKey = { name: string; expiration?: number; metadata?: unknown };
function kvKeys(cf: Cloudflare, path: string) {
  return cf.list<KvKey>(path + '/keys', {limit: 1000}, undefined, true);
}
/** Keys that expire within this margin are left to expire rather than copied with a TTL KV would reject. */
const expiryMarginSeconds = 120;
const live = (key: KvKey, now = Math.floor(Date.now() / 1000)) => !key.expiration || key.expiration > now + expiryMarginSeconds;

/** KV takes a write only with an expiration at least 60 s ahead; a key closer than this to expiring is left to expire. */
const writeMarginSeconds = 90;
const expiresWithin = (key: KvKey, seconds: number, now = Math.floor(Date.now() / 1000)) => Boolean(key.expiration && key.expiration <= now + seconds);

/**
 * A key's value, or undefined once the key has expired. A namespace takes many minutes to copy, so keys listed as live
 * expire on the way (Auth's short-lived entries). KV is eventually consistent: a key written moments ago can read as
 * missing for up to a minute, so a 404 on a key that has not expired is retried before it fails the copy.
 */
export async function kvRead(cf: Cloudflare, path: string, key: KvKey, delay = sleep, attempts = 6) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await cf.kvValue(path + '/values/' + segment(key.name));
    } catch (error) {
      if (!/HTTP 404\b/.test(error instanceof Error ? error.message : '')) throw error;
      if (expiresWithin(key, 5)) return undefined;
      if (attempt === attempts - 1) throw error;
      await delay(15_000);
    }
  }
}

export function kvKeyHash(name: string) {
  return createHash('sha256').update(name).digest('hex').slice(0, 12);
}

// Values are intentionally excluded so resuming avoids reading every KV value in the namespace;
// key names, expirations, and canonicalized metadata still catch key-set and metadata changes.
type KvCheckpoint = { sourceId: string; targetId: string; keys: number; fingerprint: string; verifiedAt: string };
type KvBulkResult = { successful_key_count?: number; unsuccessful_keys?: string[] } | null | undefined;

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return '';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort(compareCodePoints);
  const parts: string[] = [];
  for (const key of keys) {
    const v = record[key];
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(',')}}`;
}

function kvListingFingerprint(wanted: Map<string, KvKey>) {
  const entries = [...wanted.values()]
    .sort((a, b) => compareCodePoints(a.name, b.name))
    .map(key => `${key.name}\0${key.expiration ?? ''}\0${canonicalJson(key.metadata)}`)
    .join('\n');
  return `${wanted.size}:${createHash('sha256').update(entries).digest('hex')}`;
}

async function kvReadOptional(cf: Cloudflare, path: string, key: KvKey, delay = sleep) {
  try {
    return await kvRead(cf, path, key, delay);
  } catch (error) {
    if (/HTTP 404\b/.test(error instanceof Error ? error.message : '')) return undefined;
    throw error;
  }
}

export async function copyKv(
  source: Cloudflare,
  target: Cloudflare,
  name: string,
  sourceId: string,
  targetId: string,
  deadline: number,
  directory?: string,
  delay = sleep,
  log: Log = () => {},
) {
  const src = bindingPath(source, sourceId);
  const dst = bindingPath(target, targetId);
  const initialWanted = new Map((await kvKeys(source, src)).filter(key => live(key)).map(key => [key.name, key]));
  const checkpoint = directory ? join(directory, 'kv-' + name + '.json') : undefined;
  if (checkpoint && existsSync(checkpoint)) {
    const saved = readJson<KvCheckpoint>(checkpoint);
    const fingerprint = kvListingFingerprint(initialWanted);
    if (saved.sourceId === sourceId && saved.targetId === targetId) {
      if (saved.fingerprint && saved.fingerprint === fingerprint) {
        // KV refuses a list limit under 10 (HTTP 400, code 10028: final copy 47530639932 failed here on its second pass).
        const present = saved.keys === 0 || (await target.get<KvKey[]>(dst + '/keys', {limit: 10})).length > 0;
        if (present) {
          log(`KV ${name}: already verified (${saved.keys} keys, fingerprint matched), skipping.`);
          return saved.keys;
        }
      } else {
        log(`KV ${name}: source listing changed since checkpoint, recopying.`);
      }
    }
  }
  const keys = [...initialWanted.values()];
  const check = () => {
    if (Date.now() > deadline) throw new Error('KV copy exceeded its time budget');
  };
  for (let offset = 0; offset < keys.length; offset += 100) {
    check();
    const slice = keys.slice(offset, offset + 100).filter(key => !expiresWithin(key, writeMarginSeconds));
    const values = new Map<string, ArrayBuffer>();
    await pool(slice, 8, async key => {
      const value = await kvRead(source, src, key, delay);
      if (value) values.set(key.name, value);
    });
    const writes = slice.filter(key => values.has(key.name) && !expiresWithin(key, writeMarginSeconds));
    if (!writes.length) continue;
    const bulk = await target.write<KvBulkResult>('PUT', dst + '/bulk', writes.map(key => ({
      key: key.name, value: Buffer.from(values.get(key.name)!).toString('base64'),
      base64: true, expiration: key.expiration, metadata: key.metadata,
    })));
    if (bulk?.unsuccessful_keys?.length) {
      const sample = bulk.unsuccessful_keys.slice(0, 5).map(kvKeyHash).join(', ');
      throw new Error(`KV ${name}: bulk write rejected ${bulk.unsuccessful_keys.length} key(s) (key hashes: ${sample})`);
    }
  }
  // Verify against a fresh source listing: keys that expired meanwhile drop out on both sides.
  const wanted = new Map((await kvKeys(source, src)).filter(key => live(key)).map(key => [key.name, key]));
  const actual = new Map((await kvKeys(target, dst)).map(key => [key.name, key]));
  const total = wanted.size;
  let checked = 0;
  let verified = 0;
  const verificationError = (keyName: string, reason: string) => {
    const message = `KV ${name}: verification failed after checking ${checked}/${total} keys (key hash ${kvKeyHash(keyName)}, reason: ${reason})`;
    log(message);
    return new Error(message);
  };
  await pool([...wanted.values()], 8, async key => {
    check();
    // Left to expire at write time, or expired since: nothing to compare.
    if (expiresWithin(key, writeMarginSeconds)) return;
    checked++;
    const stored = actual.get(key.name);
    if (stored && stored.expiration !== key.expiration) throw verificationError(key.name, 'expiration differs');
    const [from, to] = await Promise.all([kvReadOptional(source, src, key, delay), kvReadOptional(target, dst, key, delay)]);
    if (expiresWithin(key, writeMarginSeconds)) return;
    if (!from && !to) return;
    if (!from) throw verificationError(key.name, 'missing in source');
    if (!to) throw verificationError(key.name, 'missing in target');
    if (!Buffer.from(from).equals(Buffer.from(to))) throw verificationError(key.name, 'value differs');
    verified++;
  });
  for (const [keyName, key] of actual) {
    if (!wanted.has(keyName) && live(key)) throw verificationError(keyName, 'extra key in target');
  }
  if (checkpoint) {
    writeJson(checkpoint, {
      sourceId,
      targetId,
      keys: verified,
      fingerprint: kvListingFingerprint(wanted),
      verifiedAt: new Date().toISOString(),
    } satisfies KvCheckpoint);
  }
  return verified;
}

type QueryResult = { results: Record<string, unknown>[]; success: boolean };
export async function d1Query(cf: Cloudflare, id: string, sql: string, params?: unknown[]) {
  const out = await cf.write<QueryResult[]>('POST', cf.account + '/d1/database/' + segment(id) + '/query', params ? {sql, params} : {sql});
  if (!out[0]?.success || !Array.isArray(out[0].results)) throw new Error('D1 query did not complete');
  return out[0].results;
}
/** A read-only D1 query, retried on a transient failure (POSTs are never retried by the client). */
export async function d1Read(cf: Cloudflare, id: string, sql: string, params?: unknown[], delay = sleep) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await d1Query(cf, id, sql, params);
    } catch (error) {
      const transientError = !(error instanceof ApiError) || error.status === 429 || error.status >= 500;
      if (attempt === 4 || !transientError) throw error;
      await delay(1000 * 2 ** attempt);
    }
  }
}

const quoteName = (name: string) => '"' + name.replaceAll('"', '""') + '"';
/** FTS3/4/5 shadow tables: SQLite writes them through their virtual table, never directly. */
const shadowSuffixes = ['data', 'idx', 'content', 'docsize', 'config', 'segments', 'segdir', 'stat'];
type SchemaRow = {type: string; name: string; tbl_name: string; sql: string | null};
/** Objects in creation order, with the virtual tables and their shadow tables named. */
export async function d1Schema(cf: Cloudflare, id: string) {
  const rows = (await d1Read(cf, id,
    "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid"))
    .map(row => ({type: String(row.type), name: String(row.name), tbl_name: String(row.tbl_name), sql: row.sql == null ? null : String(row.sql)}) as SchemaRow);
  const virtual = new Set(rows.filter(row => row.type === 'table' && /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql ?? '')).map(row => row.name));
  const shadow = new Set(rows.filter(row => row.type === 'table' && !virtual.has(row.name) &&
    [...virtual].some(table => shadowSuffixes.some(suffix => row.name === table + '_' + suffix))).map(row => row.name));
  return {rows, virtual, shadow};
}
async function rowCounts(cf: Cloudflare, id: string) {
  // Shadow tables are left out: their row counts depend on how the index was built, not on the data.
  const {rows, shadow} = await d1Schema(cf, id);
  const tables = rows.filter(row => row.type === 'table' && !shadow.has(row.name)).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const result: Record<string, number> = {};
  for (const row of tables) {
    const table = String(row.name);
    const [count] = await d1Read(cf, id, 'SELECT COUNT(*) AS n FROM ' + quoteName(table));
    if (!Number.isSafeInteger(count?.n)) throw new Error('Invalid D1 row count');
    result[table] = count.n as number;
  }
  return result;
}

/** Wrangler binary: CF_MOVE_WRANGLER (a path) on GitHub-hosted runners, else the workspace install. */
export function wranglerCommand(): [string, string[]] {
  return process.env.CF_MOVE_WRANGLER ? [process.env.CF_MOVE_WRANGLER, []] : ['pnpm', ['exec', 'wrangler']];
}

/** Last lines of Wrangler's stderr, with anything token-like removed. Arguments never hold secret values. */
export function wranglerTail(error: unknown) {
  const stderr = String((error as {stderr?: unknown})?.stderr ?? '');
  return stderr.split('\n').filter(Boolean).slice(-12).join('\n')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]');
}

/** D1 data commands stay silent: their output can include row data. Errors carry a fixed message, the exit code and known error codes. */
export function wrangler(args: string[], config: string, account: string, token: string, run = execFileSync) {
  const [bin, prefix] = wranglerCommand();
  try {
    run(bin, [...prefix, ...args, '--config', config], {
      env: {...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_SEND_METRICS: 'false', CI: 'true'},
      // stderr is kept only to pick out known error codes (errorCodes); nothing of it is printed.
      stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const code = (error as {status?: unknown})?.status;
    const known = errorCodes(String((error as {stderr?: unknown})?.stderr ?? ''));
    throw new Error(`Wrangler ${args.slice(0, 2).join(' ')} failed (exit ${typeof code === 'number' ? code : 'unknown'}` +
      (known.length ? '; ' + known.join(', ') : '') + ').');
  }
}

/** Fixed error codes and phrases only, never Wrangler's text: its SQL errors quote the statement, which holds row data. */
const KNOWN_ERRORS = [/\bSQLITE_[A-Z_]+\b/g, /\bD1_[A-Z_]+\b/g, /statement too long/gi, /too many SQL variables/gi,
  /no such (?:table|column)/gi, /(?:UNIQUE|FOREIGN KEY|NOT NULL|CHECK) constraint failed/gi, /syntax error/gi,
  /object name reserved for internal use/gi, /already exists/gi, /Network connection lost/gi, /timed? ?out/gi,
  /\b(?:401|403|429|5\d\d)\b/g, /Authentication error/gi, /exceeded/gi];
export function errorCodes(stderr: string) {
  const found = new Set<string>();
  for (const pattern of KNOWN_ERRORS) for (const match of stderr.matchAll(pattern)) found.add(match[0].toLowerCase().startsWith('sqlite_') || match[0].startsWith('D1_') ? match[0] : match[0].toLowerCase());
  return [...found].slice(0, 6);
}

/**
 * A SQL snapshot of a D1 database that has virtual tables, which D1's export refuses. Reads the schema and every
 * row through the query API (values as SQL literals from quote(), reals with 17 digits so they round-trip) and
 * writes what `d1 export` writes: tables, rows, then indexes, views and triggers (after the rows, so no trigger
 * fires on import). FTS tables are created with their own statements and filled row by row with their rowids;
 * their shadow tables are left to SQLite. Row data only goes to the file, never to the log.
 */
export async function dumpByQuery(cf: Cloudflare, id: string, path: string, pageSize = 200, delay = sleep) {
  const {rows, shadow, virtual} = await d1Schema(cf, id);
  const out = openSync(path, 'w', 0o600);
  const write = (line: string) => void writeSync(out, line + '\n');
  try {
    write('PRAGMA defer_foreign_keys = TRUE;');
    const tables = rows.filter(row => row.type === 'table' && !shadow.has(row.name) && row.sql);
    for (const table of tables) write(table.sql + ';');
    for (const table of tables) {
      const columns = (await d1Read(cf, id, 'PRAGMA table_info(' + quoteName(table.name) + ')', undefined, delay))
        .map(column => ({name: String(column.name), pk: Number(column.pk) || 0}));
      if (!columns.length) throw new Error('D1 table has no readable columns: ' + table.name);
      const literals = columns.map(({name}, index) => {
        const c = quoteName(name);
        return `CASE typeof(${c}) WHEN 'real' THEN printf('%!.17g', ${c}) ELSE quote(${c}) END AS c${index}`;
      }).join(', ');
      const isVirtual = virtual.has(table.name);
      const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(table.sql ?? '');
      const keys = columns.filter(column => column.pk).sort((a, b) => a.pk - b.pk);
      const emit = (row: Record<string, unknown>) => {
        for (const statement of insertStatements(table.name, columns.map(c => c.name), columns.map((_, i) => String(row['c' + i])),
          isVirtual ? String(row.k) : undefined, isVirtual ? undefined : keys.map(key => columns.indexOf(key)))) write(statement);
      };
      if (withoutRowid) {
        const order = keys.map(({name}) => quoteName(name)).join(', ');
        for (let offset = 0; ; offset += pageSize) {
          const page = await d1Read(cf, id, `SELECT ${literals} FROM ${quoteName(table.name)} ORDER BY ${order} LIMIT ? OFFSET ?`, [pageSize, offset], delay);
          page.forEach(emit);
          if (page.length < pageSize) break;
        }
        continue;
      }
      for (let after = Number.MIN_SAFE_INTEGER; ;) {
        const page = await d1Read(cf, id, `SELECT rowid AS k, ${literals} FROM ${quoteName(table.name)} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
          [after, pageSize], delay);
        page.forEach(emit);
        if (page.length < pageSize) break;
        after = Number(page[page.length - 1].k);
        if (!Number.isSafeInteger(after)) throw new Error('D1 rowid out of range in ' + table.name);
      }
    }
    // AUTOINCREMENT counters: inserting the rows only raises a counter to the highest id still present, so ids of
    // deleted rows would be handed out again. sqlite_sequence exists once such a table has been created.
    const sequence = await d1Read(cf, id, "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'", undefined, delay);
    if (sequence.length) {
      for (const row of await d1Read(cf, id, 'SELECT name, seq FROM sqlite_sequence ORDER BY name', undefined, delay)) {
        const seq = Number(row.seq);
        if (!Number.isSafeInteger(seq)) throw new Error('D1 AUTOINCREMENT counter out of range in ' + String(row.name));
        const name = "'" + String(row.name).replaceAll("'", "''") + "'";
        write(`INSERT INTO sqlite_sequence (name, seq) SELECT ${name}, ${seq} WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ${name});`);
        write(`UPDATE sqlite_sequence SET seq = ${seq} WHERE name = ${name};`);
      }
    }
    for (const row of rows) {
      if (row.type !== 'table' && row.sql && !shadow.has(row.tbl_name)) write(row.sql + ';');
    }
  } finally {
    closeSync(out);
  }
  return {virtualTables: virtual.size};
}

/** D1 refuses a statement over 100 KB; a row is written in pieces well below that. */
const STATEMENT_BYTES = 90_000;
const TEXT_PIECE = 20_000;

/**
 * The INSERT of one row from its SQL literals. A row too long for one statement (a long transcript) is inserted with
 * its long text values empty, then each is appended in pieces (UPDATE … SET c = c || '…'), found again by its rowid
 * (or its primary key). A long BLOB cannot be split that way and fails the copy.
 */
export function insertStatements(table: string, names: string[], values: string[], rowid?: string, keyIndexes?: number[]) {
  const into = (vals: string[]) => 'INSERT INTO ' + quoteName(table) + ' (' + (rowid !== undefined ? 'rowid, ' : '') +
    names.map(quoteName).join(', ') + ') VALUES(' + (rowid !== undefined ? rowid + ', ' : '') + vals.join(',') + ');';
  const whole = into(values);
  if (Buffer.byteLength(whole) <= STATEMENT_BYTES) return [whole];
  const long = values.map((value, index) => Buffer.byteLength(value) > TEXT_PIECE && !keyIndexes?.includes(index) ? index : -1).filter(index => index >= 0);
  for (const index of long) if (!values[index].startsWith("'")) throw new Error(`A value in ${table}.${names[index]} is too large to copy`);
  const first = into(values.map((value, index) => long.includes(index) ? "''" : value));
  if (Buffer.byteLength(first) > STATEMENT_BYTES) throw new Error(`A row of ${table} is too large to copy`);
  const where = rowid !== undefined ? 'rowid = ' + rowid
    : keyIndexes?.length ? keyIndexes.map(index => quoteName(names[index]) + ' = ' + values[index]).join(' AND ')
    : undefined;
  if (!where) throw new Error(`A row of ${table} is too large to copy and has no key to complete it by`);
  const statements = [first];
  for (const index of long) {
    const text = [...values[index].slice(1, -1).replaceAll("''", "'")];
    for (let at = 0; at < text.length; at += TEXT_PIECE / 4) {
      const piece = text.slice(at, at + TEXT_PIECE / 4).join('').replaceAll("'", "''");
      statements.push(`UPDATE ${quoteName(table)} SET ${quoteName(names[index])} = ${quoteName(names[index])} || '${piece}' WHERE ${where};`);
    }
  }
  return statements;
}

/**
 * Rehearsal only: forgets the D1 checkpoints of an earlier rehearsal. Each rehearsal makes a fresh final copy and
 * empties the target afterwards, so a checkpoint left in its directory describes a copy that no longer exists.
 */
export function clearD1Checkpoints(directory: string) {
  if (!existsSync(directory)) return 0;
  const markers = readdirSync(directory).filter(name => /^d1-.+\.json$/.test(name));
  for (const name of markers) rmSync(join(directory, name), {force: true});
  return markers.length;
}

/**
 * Rehearsal only: forgets verified KV checkpoints of an earlier rehearsal whose target copies were emptied.
 */
export function clearKvCheckpoints(directory: string) {
  if (!existsSync(directory)) return 0;
  const markers = readdirSync(directory).filter(name => /^kv-.+\.json$/.test(name));
  for (const name of markers) rmSync(join(directory, name), {force: true});
  return markers.length;
}

export async function copyD1(r: Resource, source: Cloudflare, target: Cloudflare, tokens: {source: string; target: string}, map: IdMap, directory: string,
  run: typeof execFileSync = execFileSync) {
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
    const dst = join(temp, 'target.json');
    writeJson(dst, {name: 'cf-move', account_id: target.id, d1_databases: [{binding: 'DB', database_name: r.name, database_id: targetId}]});
    const dump = join(temp, 'snapshot.sql');
    // Every database is read through the query API. D1's export refuses virtual tables (the search DB's FTS5 index),
    // and it writes a long row as one statement, which the import refuses over 100 KB; this dump splits such rows.
    await dumpByQuery(source, id, dump);
    writeJson(marker, {source: before, verified: false});
    wrangler(['d1', 'execute', 'DB', '--remote', '--yes', '--file', dump], dst, target.id, tokens.target, run);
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

/**
 * Super Slurper refused the R2 Write token. If the account has a permission group for data migration, retry once
 * with a short-lived token holding it plus Workers R2 Storage Write; otherwise return undefined (copy on the runner).
 * Logs only permission group names.
 */
async function slurpWithMigrationGroup(target: Cloudflare, access: R2Access, sourceAccount: string, buckets: Resource[],
  directory: string, log: Log, deadline: number, run: string, status: number) {
  const groups = await target.list<Item>(target.account + '/tokens/permission_groups').catch(() => [] as Item[]);
  const related = groups.map(group => String(group.name)).filter(name => /slurper|migrat|r2/i.test(name)).sort();
  log(`Super Slurper refused the job (HTTP ${status}). Related permission groups in the account: ${related.join(', ') || 'none'}.`);
  const migration = groups.filter(group => /slurper|data migration/i.test(String(group.name)) &&
    (!Array.isArray(group.scopes) || group.scopes.includes('com.cloudflare.api.account')));
  if (migration.length !== 1) {
    log('Copying on the runner instead.');
    return undefined;
  }
  const name = String(migration[0].name);
  const exact = new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');
  let id: string | undefined;
  const token = await mintAccountToken(target, {name: 'cf-move-slurper-' + run, groups: [r2Write, {pattern: exact, label: name}],
    lifetimeMs: hours(7)}, created => void (id = created), actionsMask);
  try {
    log(`Retrying Super Slurper with a short-lived token holding "${name}" and Workers R2 Storage Write.`);
    return await slurpAll(target.withToken(token.value, false), access, sourceAccount, buckets, directory, log, deadline);
  } catch (error) {
    if (!(error instanceof ApiError) || ![401, 403].includes(error.status)) throw error;
    log(`Super Slurper still refused the job (HTTP ${error.status}); copying on the runner instead.`);
    return undefined;
  } finally {
    // Running jobs keep the S3 keys they were given; this token only creates and reads jobs.
    await revokeToken(target, id ?? token.id).catch(() => {});
  }
}

export type MakeS3 = (endpoint: string, credentials: S3Credentials) => S3;
const defaultS3: MakeS3 = (endpoint, credentials) => new S3(endpoint, credentials);
export type CopyOptions = {final: boolean; fallback: boolean; run: string; log?: Log; deadlineMinutes?: number; makeS3?: MakeS3;
  /**
   * Buckets this pass leaves out, copy and verification both: huge media buckets that are copied in the background
   * after the target is live. They are named in the report. Evidence buckets can never be deferred.
   */
  defer?: string[];
  /** Runs one diagnostic rclone copy (rcloneProbe) before the runner copies. */
  probe?: typeof rcloneProbe};

export async function dataCopy(source: Cloudflare, target: Cloudflare, tokens: {source: string; target: string}, i: Inventory, map: IdMap,
  directory: string, options: CopyOptions) {
  const log = options.log ?? (line => void process.stdout.write(line + '\n'));
  const make = options.makeS3 ?? defaultS3;
  const deadline = Date.now() + (options.deadlineMinutes ?? 300) * 60_000;
  const all = i.resources.filter(r => r.kind === 'r2');
  const deferred = [...new Set(options.defer ?? [])];
  for (const name of deferred) {
    const bucket = all.find(r => r.name === name);
    if (!bucket) throw new Error('Cannot defer ' + name + ': it is not an R2 bucket of ' + i.env);
    if (bucket.policy === 'preserve') throw new Error('Cannot defer ' + name + ': evidence buckets are always copied and verified');
  }
  const buckets = all.filter(r => !deferred.includes(r.name));
  if (deferred.length) log(`R2: deferred, neither copied nor verified in this pass: ${deferred.join(', ')}.`);
  const verify: unknown[] = [];
  const accounts = {source: source.id, target: target.id};
  if (buckets.length) {
    const access = await r2Access(source, tokens.source, target, options.run, {source: buckets[0], target: buckets[0]});
    for (const note of access.notes) log(note);
    try {
      const nonEmpty: Resource[] = [];
      for (const r of buckets) {
        const src = make(r2Endpoint(source.id, r.jurisdiction), access.source);
        if ((await src.list(r.name, '', 1)).length) nonEmpty.push(r);
      }
      log(`R2: ${nonEmpty.length} of ${buckets.length} buckets hold objects.`);
      const copyOnRunner = async () => {
        const runs = new Map<string, Tracking>();
        const failures: string[] = [];
        let totalBytes = 0;
        const began = Date.now();
        let probed = false;
        for (const r of nonEmpty) {
          runs.set(r.name, {id: 'runner', startedAt: new Date().toISOString()});
          try {
            const result = await copyBucket(r, access, accounts, make, {
              // One rclone -vv probe per run, on the first object that still needs copying: evidence for why rclone fails.
              probe: options.probe && !probed ? key => { probed = true; options.probe!(r, key, access, accounts, log); } : undefined,
              log,
            });
            totalBytes += result.bytes;
            log(`R2 ${r.name}: ${result.objects} objects (${formatBytes(result.sourceBytes)}); copied ${result.copied}` +
              ` (${formatBytes(result.bytes)}), ${result.present} already there` +
              (result.vanished ? `, ${result.vanished} deleted at the source since the listing` : '') + `; ${result.seconds.toFixed(1)} s, ${perHour(result.bytes, result.seconds)}.`);
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            failures.push(reason);
            log(reason);
          }
        }
        const seconds = (Date.now() - began) / 1000;
        log(`R2 total: ${formatBytes(totalBytes)} copied in ${seconds.toFixed(0)} s (${perHour(totalBytes, seconds)}).`);
        if (failures.length) throw new Error(`R2 copy failed for ${failures.length} bucket(s):\n` + failures.join('\n'));
        return runs;
      };
      let started: Map<string, Tracking>;
      if (options.fallback) {
        started = await copyOnRunner();
      } else {
        try {
          started = await slurpAll(access.targetApi ?? target, access, source.id, nonEmpty, directory, log, deadline);
        } catch (error) {
          // Super Slurper's API permission is undocumented. When the account refuses the job, copy on the runner.
          if (!(error instanceof ApiError) || ![401, 403].includes(error.status)) throw error;
          started = await slurpWithMigrationGroup(target, access, source.id, nonEmpty, directory, log, deadline, options.run, error.status)
            ?? await copyOnRunner();
        }
      }
      for (const r of buckets) {
        const copyStartedAt = started.get(r.name)?.startedAt ?? new Date().toISOString();
        verify.push(await r2Verify(r, access, accounts, directory, {final: options.final, copyStartedAt}, log, make));
      }
    } finally {
      await access.release();
    }
  }
  for (const r of i.resources) {
    if (options.final && Date.now() > deadline) throw new Error('Final copy exceeded its time budget');
    if (options.final && r.kind === 'd1' && r.policy === 'copy') {
      verify.push({database: r.name, tables: await copyD1(r, source, target, tokens, map, directory)});
      log(`D1 ${r.name}: row counts match.`);
    }
    if (options.final && r.kind === 'kv' && r.policy === 'copy') {
      const keys = await copyKv(source, target, r.name, r.id!, map.ids[r.id!], deadline, directory, sleep, log);
      verify.push({namespace: r.name, keys});
      log(`KV ${r.name}: ${keys} keys verified.`);
    }
  }
  const report = {sourceAccount: source.id, targetAccount: target.id, env: i.env, final: options.final, verify,
    ...(deferred.length ? {deferredBuckets: deferred} : {})};
  writeJson(join(directory, 'verified-data.json'), report);
  return report;
}

/**
 * After a rehearsal: empties the target D1 databases and KV namespaces the final pass filled, so the real cutover
 * starts from empty destinations. R2 copies stay (the final pass is incremental). Target only.
 */
export async function resetTargetCopies(target: Cloudflare, i: Inventory, map: IdMap, log: Log) {
  for (const r of i.resources) {
    if (r.kind === 'd1' && r.policy === 'copy') {
      const id = map.ids[r.id!];
      if (!id) throw new Error('Unmapped D1 database ' + r.name);
      // Virtual tables go before the plain ones and take their shadow tables with them (D1 refuses to drop a shadow table).
      const {rows, virtual, shadow} = await d1Schema(target, id);
      const rank = (row: {type: string; name: string}) => row.type === 'trigger' ? 0 : row.type === 'view' ? 1 : virtual.has(row.name) ? 2 : 3;
      // Newest first within each kind: a table that references another was created after it, and dropping the
      // referenced table first fails while its rows are still referenced.
      const order = new Map(rows.map((row, index) => [row, index]));
      const statements = rows.filter(row => ['view', 'trigger', 'table'].includes(row.type) && !shadow.has(row.name))
        .sort((a, b) => rank(a) - rank(b) || order.get(b)! - order.get(a)!)
        .map(row => `DROP ${row.type.toUpperCase()} IF EXISTS ${quoteName(row.name)};`);
      if (statements.length) await d1Query(target, id, 'PRAGMA defer_foreign_keys = on; ' + statements.join(' '));
      if (Object.keys(await rowCounts(target, id)).length) throw new Error('Target D1 reset did not complete for ' + r.name);
      log(`Reset target D1 ${r.name} (${statements.length} objects dropped).`);
    }
    if (r.kind === 'kv' && r.policy === 'copy') {
      const id = map.ids[r.id!];
      const path = bindingPath(target, id);
      const keys = await kvKeys(target, path);
      for (let offset = 0; offset < keys.length; offset += 1000) {
        await target.write('POST', path + '/bulk/delete', keys.slice(offset, offset + 1000).map(key => key.name));
      }
      log(`Reset target KV ${r.name} (${keys.length} keys deleted).`);
    }
  }
}
