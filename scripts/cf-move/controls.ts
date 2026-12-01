import { execFileSync } from 'node:child_process';
import { Cloudflare, segment, sleep } from './cloudflare.ts';
import type { Environment, Inventory } from './inventory.ts';
import { required } from './copy.ts';
import type { IdMap } from './provision.ts';

const flagKey = 'maintenance:write-freeze';
type Entry = {inventory: Inventory};

function envHost(prefix: string, env: Environment) {
  return prefix + (env === 'prod' ? '' : '.' + env) + '.alummahnow.net';
}

export function controlHosts(env: Environment) {
  const profile = env === 'prod' ? 'profile.auth.alummahnow.net' : 'profile.auth.' + env + '.alummahnow.net';
  const hosts = ['videos.api', 'admin.api', 'auth', 'cms', 'www'].map(prefix => envHost(prefix, env)).concat(profile);
  // The sites Worker answers on sites.alummahnow.org in production only. In QA and stage its hosts are
  // <slug>.<env>.alummahnow.org, which no edge certificate covers (Universal SSL stops at one level), so there is no
  // HTTPS host to probe; it reads the same APP_CONFIG write-freeze flag through the shared render package.
  return env === 'prod' ? hosts.concat('sites.alummahnow.org') : hosts;
}

/**
 * Writes the write-freeze flag. 'sealed' is still "on" for every write check, and also closes admin-api's error
 * ingest, which stays open while the flag is plainly "on" so the freeze can report dead-letter backlogs.
 */
export async function setFreeze(account: Cloudflare, entries: Entry[], active: boolean | 'sealed', maps?: IdMap[]) {
  for (const [index, {inventory}] of entries.entries()) {
    const source = inventory.resources.find(resource => resource.kind === 'kv' && resource.name === 'APP_CONFIG')?.id;
    const id = maps && source ? maps[index].ids[source] : source;
    if (!id || !/^[a-f0-9]{32}$/i.test(id)) throw new Error('Missing APP_CONFIG namespace for ' + inventory.env);
    await account.write('PUT', account.account + '/storage/kv/namespaces/' + segment(id) + '/bulk',
      [{key: flagKey, value: active === 'sealed' ? 'sealed' : active ? 'on' : 'off'}]);
  }
}

export async function verifyFreeze(entries: Entry[], active: boolean, request = fetch, delay = sleep, attempts = 12) {
  const hosts = entries.flatMap(({inventory}) => controlHosts(inventory.env));
  let failing: string[] = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    failing = [];
    for (const host of hosts) {
      let healthy = true;
      const status = await request('https://' + host + '/public/maintenance', {
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      const data = status?.ok ? await status.json().catch(() => null) as {active?: boolean} | null : null;
      if (data?.active !== active) healthy = false;
      if (active && data?.active) {
        const probes = [{path: '/public/maintenance-probe', method: 'POST'}];
        if (host.startsWith('videos.api.')) {
          probes.push({path: '/api/videos/tus/__cf_move_probe__', method: 'PATCH'});
        }
        if (host.startsWith('admin.api.')) {
          probes.push({path: '/api/admin/import/__cf_move_probe__', method: 'POST'});
        }
        for (const {path, method} of probes) {
          const probe = await request('https://' + host + path, {
            method, redirect: 'error', signal: AbortSignal.timeout(10_000),
          }).catch(() => null);
          const body = probe?.status === 503 ? await probe.json().catch(() => null) as {code?: string} | null : null;
          if (body?.code !== 'maintenance' || !probe?.headers.has('Retry-After')) healthy = false;
        }
      }
      if (!healthy) failing.push(host);
    }
    if (!failing.length) return;
    if (attempt + 1 < attempts) await delay(15_000);
  }
  throw new Error('Application ingress did not converge to the requested maintenance state: ' + failing.join(', '));
}

export async function flushCounters(source: Cloudflare, inventory: Inventory, key: string, request = fetch,
  log: (line: string) => void = line => void process.stdout.write(line + '\n'), concurrency = 8,
  retries = 8, retryDelayMs = 1000) {
  const worker = inventory.workers.find(item => /^al-ummah-now-comms(?:-qa|-stage)?$/.test(item.name));
  if (!worker || !key) throw new Error('Missing authenticated comms configuration for ' + inventory.env);
  const base = source.account + '/workers/durable_objects/namespaces';
  const namespaces = await source.list<{id: string; class: string; script: string}>(base, {per_page: 50});
  const matches = namespaces.filter(ns => ns.script === worker.name && ns.class === 'WebSocketDurableObject');
  if (matches.length !== 1) throw new Error('Expected one comms Durable Object namespace for ' + worker.name);
  const getObjects = () => source.list<{id: string; hasStoredData: boolean}>(
    base + '/' + segment(matches[0].id) + '/objects', {limit: 1000}, undefined, true,
  );
  const attempt = async (id: string, method: string) => {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid comms Durable Object ID');
    const result = await request('https://' + envHost('realtime', inventory.env) + '/internal/counter-drain/' + id, {
      method, headers: {'X-API-Key': key}, redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    const value = result.ok ? await result.json() as {pending: number} : undefined;
    if (!value || !Number.isSafeInteger(value.pending) || value.pending < 0) {
      throw Object.assign(new Error(`Comms counter call failed for ${inventory.env} (HTTP ${result.status})`),
        {retry: result.status === 429 || result.status >= 500});
    }
    return value.pending;
  };
  // Tens of thousands of calls go out per freeze, so a network blip or a short run of 5xx (a Durable Object reset, a
  // Cloudflare API incident: rehearsal 46692290676 failed on three 500s in 3 s) must not end the run. Backoff doubles
  // up to 15 s, about 75 s over 8 tries.
  const call = async (id: string, method: string) => {
    for (let tries = 1; ; tries++) {
      try {
        return await attempt(id, method);
      } catch (error) {
        const transient = (error as {retry?: boolean}).retry !== false &&
          !(error instanceof Error && error.message.startsWith('Invalid'));
        if (!transient || tries >= retries) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.min(15 * retryDelayMs, retryDelayMs * 2 ** (tries - 1))));
      }
    }
  };
  const inParallel = async (ids: string[], label: string, work: (id: string) => Promise<void>) => {
    let next = 0;
    let done = 0;
    let failed = false;
    let lastLog = Date.now();
    // The first failure stops every lane: the caller thaws QA next, and no call may go out after that.
    // It returns only once every lane has stopped, so nothing is still calling when the caller thaws QA.
    const lanes = await Promise.allSettled(Array.from({length: Math.min(concurrency, ids.length)}, async () => {
      while (next < ids.length && !failed) {
        try {
          await work(ids[next++]);
        } catch (error) {
          failed = true;
          throw error;
        }
        done++;
        if (Date.now() - lastLog >= 30_000) {
          lastLog = Date.now();
          log(`freeze: ${label} ${done} of ${ids.length} comms Durable Objects (${inventory.env}).`);
        }
      }
    }));
    const rejected = lanes.find((lane): lane is PromiseRejectedResult => lane.status === 'rejected');
    if (rejected) throw rejected.reason;
  };
  const before = new Set((await getObjects()).filter(row => row.hasStoredData).map(row => row.id));
  log(`freeze: flushing counters in ${before.size} comms Durable Objects (${inventory.env}), ${concurrency} at a time.`);
  await inParallel([...before], 'counters flushed in', async id => {
    let pending = await call(id, 'GET');
    for (let tries = 0; pending && tries < 5; tries++) pending = await call(id, 'POST');
    if (pending) throw new Error('Comms counters remain pending for ' + inventory.env);
  });
  const after = (await getObjects()).filter(row => row.hasStoredData).map(row => row.id);
  if (after.some(id => !before.has(id))) throw new Error('Comms counter writes continued after freeze for ' + inventory.env);
  log(`freeze: checking ${after.length} comms Durable Objects stayed drained (${inventory.env}).`);
  await inParallel(after, 'checked', async id => {
    if (await call(id, 'GET')) throw new Error('Comms counter writes continued after freeze for ' + inventory.env);
  });
}

const authRepo = 'Al-Ummah-Now/AlUmmahNowAuth';
type Gh = (args: string[]) => string;
const gh: Gh = args => {
  if (!process.env.GH_TOKEN) throw new Error('Configure CF_MOVE_GH_TOKEN for Auth deployment');
  try {
    return execFileSync('gh', args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  } catch {
    throw new Error('Auth GitHub operation failed: ' + args.slice(0, 2).join(' '));
  }
};

export async function authRelease(number: string, head: string, command = gh) {
  if (!/^[1-9][0-9]*$/.test(number) || !/^[a-f0-9]{40}$/.test(head)) {
    throw new Error('Set the reviewed Auth config PR and exact head');
  }
  const view = () => JSON.parse(command(['pr', 'view', number, '--repo', authRepo,
    '--json', 'state,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository,headRepositoryOwner,mergeCommit,mergeable,statusCheckRollup']));
  let pr = view();
  if (pr.headRefOid !== head || pr.baseRefName !== 'main' || pr.headRefName !== 'ops/dedicated-cloudflare-config' ||
      pr.isCrossRepository !== false || pr.headRepositoryOwner?.login !== 'Al-Ummah-Now') {
    throw new Error('Auth config PR does not match approved head and refs');
  }
  if (pr.state === 'OPEN') {
    if (pr.mergeable !== 'MERGEABLE' || !pr.statusCheckRollup?.length ||
        pr.statusCheckRollup.some((check: {conclusion?: string}) =>
          !['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(check.conclusion ?? ''))) {
      throw new Error('Auth config PR has unresolved checks or conflicts');
    }
    if (pr.isDraft) command(['pr', 'ready', number, '--repo', authRepo]);
    command(['pr', 'merge', number, '--repo', authRepo, '--rebase', '--admin', '--match-head-commit', head]);
    pr = view();
  }
  const merged = pr.mergeCommit?.oid;
  if (pr.state !== 'MERGED' || !/^[a-f0-9]{40}$/.test(merged ?? '')) throw new Error('Unable to verify Auth config merge');
  const runs: {conclusion: string; status: string; headSha: string}[] = JSON.parse(command([
    'run', 'list', '--repo', authRepo, '--workflow', 'release.yml', '--event', 'push', '--commit', merged,
    '--limit', '1', '--json', 'conclusion,status,headSha',
  ]));
  const release = runs[0];
  if (!release || release.headSha !== merged || release.status !== 'completed') return 'paused' as const;
  if (release.conclusion !== 'success') throw new Error('Auth stage-to-production release failed for the merged config');
}

export const reviewedAuthRelease = () =>
  authRelease(required('CF_MOVE_AUTH_CONFIG_PR'), required('CF_MOVE_AUTH_CONFIG_HEAD'));
