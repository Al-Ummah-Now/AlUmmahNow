import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Cloudflare, segment } from './cloudflare.ts';
import { actionsMask, required } from './copy.ts';
import type { Dashboard, Item } from './discovery.ts';
import type { ZoneMap } from './dns.ts';
import { readJson } from './files.ts';
import { attachDomains, bootstrapWorkers, checkZones } from './go-live.ts';
import { loadInterim } from './interim.ts';
import type { Inventory } from './inventory.ts';
import { wranglerRunner } from './relay.ts';
import type { S3 } from './s3.ts';
import { readState, stateBucket, stateClient } from './state.ts';

// Side jobs that run next to a long step of the move (the final copy holds the workflow's queue for hours). They use
// the target account only and never take the state lock or write the state, so they cannot disturb the running step.
//   peek   read-only: what the copy has reached (Super Slurper jobs, target buckets, D1 databases, Workers).
//   stubs  creates the production Workers the target lacks as stubs and attaches their custom domains.
// Logs are public: names, counts, states and times only. No ids.

const log = (line: string) => void process.stdout.write(line + '\n');
const run = () => (process.env.GITHUB_RUN_ID ?? 'local') + '-' + (process.env.GITHUB_RUN_ATTEMPT ?? '1');
const gb = (bytes: number) => (bytes / 1e9).toFixed(2) + ' GB';

/** One line per section that fails: a peek must show everything it can read. */
async function section(title: string, work: () => Promise<void>) {
  log('');
  log('## ' + title);
  try {
    await work();
  } catch (error) {
    log('unreadable: ' + (error instanceof Error ? error.message : 'unknown failure'));
  }
}

export async function peek(target: Cloudflare, s3: S3) {
  await section('State lock', async () => {
    const lock = await s3.get(stateBucket, 'lock.json');
    if (!lock) return log('free');
    const owner = JSON.parse(lock.body.toString('utf8')) as {step?: string; env?: string; acquiredAt?: string};
    log(`held by ${owner.step} ${owner.env} since ${owner.acquiredAt}`);
  });
  await section('Super Slurper jobs (newest first)', async () => {
    const path = target.account + '/slurper/jobs';
    // The list's paging parameters are undocumented: ask for more, and take the default page if that is refused.
    const jobs = await target.get<Item[]>(path, {limit: 50}).catch(() => target.get<Item[]>(path)) ?? [];
    const time = (job: Item, name: string) => String(job[name] ?? job[name.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase())] ?? '-');
    for (const job of jobs.sort((a, b) => time(b, 'createdAt').localeCompare(time(a, 'createdAt'))).slice(0, 40)) {
      const counts = await target.get<Item>(path + '/' + segment(String(job.id)) + '/progress').catch(() => undefined);
      log(`${(job.target as Item | undefined)?.bucket}: ${job.status}, created ${time(job, 'createdAt')}, finished ${time(job, 'finishedAt')}` +
        (counts ? `; ${counts.transferredObjects ?? 0} transferred, ${counts.skippedObjects ?? 0} skipped, ${counts.failedObjects ?? 0} failed of ${counts.objects ?? '?'}` : ''));
    }
    log(`${jobs.length} job(s) listed.`);
  });
  await section('Target R2 buckets', async () => {
    const listed = await target.get<{buckets?: Item[]}>(target.account + '/r2/buckets', {per_page: 1000});
    for (const bucket of listed?.buckets ?? []) {
      const name = String(bucket.name);
      if (name === stateBucket) continue;
      try {
        const objects = await s3.list(name);
        const newest = objects.reduce((latest, object) => object.lastModified > latest ? object.lastModified : latest, '');
        log(`${name}: ${objects.length} objects, ${gb(objects.reduce((sum, object) => sum + object.size, 0))}, newest ${newest || '-'}`);
      } catch (error) {
        log(`${name}: unreadable (${error instanceof Error ? error.message : 'unknown failure'})`);
      }
    }
  });
  await section('Target D1 databases', async () => {
    for (const row of await target.list<Item>(target.account + '/d1/database', {per_page: 100})) {
      const details = await target.get<Item>(target.account + '/d1/database/' + segment(String(row.uuid)));
      log(`${row.name}: ${details?.num_tables ?? '?'} tables, ${details?.file_size ?? '?'} bytes`);
    }
  });
  await section('Target Workers', async () => {
    const scripts = await target.list<Item>(target.account + '/workers/scripts', {per_page: 100});
    log(`${scripts.length} script(s): ${scripts.map(script => script.id).sort().join(', ') || 'none'}`);
    const domains = await target.list<Item>(target.account + '/workers/domains', {per_page: 100});
    for (const domain of domains) log(`${domain.hostname} -> ${domain.service}`);
    log(`${domains.length} custom domain(s).`);
  });
}

/** Stub Workers and their custom domains, from a private copy of the state that is read without the lock and thrown away. */
export async function stubs(target: Cloudflare, token: string, s3: S3, env: 'prod') {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-side-'));
  try {
    log(`Read ${await readState(s3, directory)} state files (no lock, read-only).`);
    // Go-live deletes interim records under the state lock. This job cannot, so it refuses to attach over them.
    if (loadInterim(directory).records.some(record => record.env === env)) {
      throw new Error('Interim DNS records exist for ' + env + '. Run go-live bootstrap-workers instead: it removes them first.');
    }
    const entry = readJson<{inventory: Inventory; dashboard: Dashboard}>(join(directory, env, 'dashboard.private.json'));
    if (entry.inventory.env !== env || entry.dashboard.sourceAccount === target.id) throw new Error('The state snapshot is not the source snapshot of ' + env);
    const zoneMap = readJson<ZoneMap>(join(directory, 'zone-map.json'));
    const credentials = {account: target.id, token};
    await bootstrapWorkers(target, entry.inventory, wranglerRunner({source: credentials, target: credentials}), log);
    await checkZones(target, zoneMap, log);
    await attachDomains(target, entry.inventory, entry.dashboard, zoneMap, log);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}

async function main() {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {confirm: {type: 'string'}}});
  const job = positionals[0];
  if (positionals.length !== 1 || !['peek', 'stubs'].includes(job)) throw new Error('Usage: side.ts peek | stubs --confirm "APPLY stubs prod"');
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('Side jobs run in the approved GitHub Actions workflow');
  if (job === 'stubs' && values.confirm !== 'APPLY stubs prod') throw new Error('Confirm with: APPLY stubs prod');
  const token = required('CF_MOVE_TARGET_API_TOKEN');
  const target = new Cloudflare(required('CF_MOVE_TARGET_ACCOUNT_ID'), token);
  const {s3, close} = await stateClient(target, token, run(), actionsMask);
  try {
    if (job === 'peek') await peek(target, s3);
    else await stubs(target, token, s3, 'prod');
  } finally {
    await close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    process.stderr.write('cf-move side: ' + (error instanceof Error ? error.message : 'unknown failure') + '\n');
    process.exitCode = 1;
  });
}
