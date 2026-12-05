import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Cloudflare, segment, sleep } from './cloudflare.ts';
import type { Environment, Inventory } from './inventory.ts';
import { required } from './copy.ts';
import { readJson, writeJson } from './files.ts';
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

/**
 * Checks every ingress host answers with the requested maintenance state. `closedOk` is for a source whose zones the
 * registrar move already took off Cloudflare's edge: a host that no longer answers as the application (a Cloudflare
 * error page, a DNS or TLS failure) takes no requests, so it counts as closed. A host that still answers must match.
 * `absentOk` is for the check that maintenance is off after a first deploy of what production ran: a release older
 * than the write freeze answers 404 for the maintenance endpoint (production CMS v2026.11.28.3, run 47539744563),
 * and an application without a freeze cannot be left frozen. Returns the hosts passed that way.
 */
export async function verifyFreeze(entries: Entry[], active: boolean, request = fetch, delay = sleep, attempts = 12, closedOk = false,
  absentOk = false) {
  const hosts = entries.flatMap(({inventory}) => controlHosts(inventory.env));
  let failing: string[] = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    failing = [];
    const absent: string[] = [];
    for (const host of hosts) {
      let healthy = true;
      const status = await request('https://' + host + '/public/maintenance', {
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      const data = status?.ok ? await status.json().catch(() => null) as {active?: boolean} | null : null;
      if (closedOk && typeof data?.active !== 'boolean') continue;
      if (absentOk && !active && status?.status === 404) {
        absent.push(host);
        continue;
      }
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
    if (!failing.length) return absent;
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
  if (!process.env.GH_TOKEN) throw new Error('Configure GH_TOKEN or CF_MOVE_GH_TOKEN for GitHub operations');
  try {
    return execFileSync('gh', args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  } catch {
    const label = args.filter(arg => !arg.startsWith('-')).slice(0, 2).join(' ');
    throw new Error('GitHub operation failed: ' + label);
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

export type ScheduledWorkflow = { repo: string; path: string; envs: readonly Environment[] };

/**
 * GitHub-scheduled workflows in this repository that touch a frozen environment or the source Cloudflare account.
 * Disabled at freeze and re-enabled at thaw (or resume-target in a cutover). Scheduled workflows in
 * AlUmmahNowAuth and AlUmmahNowUI check the environment's public maintenance flag and skip on their own.
 */
export const scheduledWorkflowInventory: readonly ScheduledWorkflow[] = [
  {repo: 'Al-Ummah-Now/AlUmmahNow', path: '.github/workflows/e2e-run-users-sweep.yml', envs: ['qa', 'prod']},
  {repo: 'Al-Ummah-Now/AlUmmahNow', path: '.github/workflows/bunny-qa-status.yml', envs: ['qa', 'stage', 'prod']},
  {repo: 'Al-Ummah-Now/AlUmmahNow', path: '.github/workflows/qa-cleanup.yml', envs: ['qa', 'prod']},
  {repo: 'Al-Ummah-Now/AlUmmahNow', path: '.github/workflows/cleanup-pr-previews.yml', envs: ['qa', 'stage', 'prod']},
  {repo: 'Al-Ummah-Now/AlUmmahNow', path: '.github/workflows/prod-test-data.yml', envs: ['prod']},
  {repo: 'Al-Ummah-Now/AlUmmahNow', path: '.github/workflows/secrets-check.yml', envs: ['qa', 'stage', 'prod']},
];

export function scheduledWorkflowsFor(envs: readonly Environment[]) {
  return scheduledWorkflowInventory.filter(item => item.envs.some(env => envs.includes(env)));
}

export type DisabledWorkflowRecord = { repo: string; id: number; path: string };
export const disabledWorkflowsPath = (directory: string, env: Environment) => join(directory, env, 'disabled-workflows.json');

type ListedWorkflow = { id: number; path: string; state: string };
type WorkflowRun = { id: number; status: string };

export async function disableScheduledWorkflows(
  directory: string,
  env: Environment,
  envs: readonly Environment[],
  command: Gh = gh,
  delay = sleep,
  log: (line: string) => void = line => void process.stdout.write(line + '\n'),
) {
  const targets = scheduledWorkflowsFor(envs);
  const statePath = disabledWorkflowsPath(directory, env);
  const existing = existsSync(statePath) ? readJson<{workflows: DisabledWorkflowRecord[]}>(statePath).workflows : [];
  const disabled: DisabledWorkflowRecord[] = [...existing];
  const byRepo = new Map<string, ScheduledWorkflow[]>();
  for (const target of targets) {
    const list = byRepo.get(target.repo) ?? [];
    list.push(target);
    byRepo.set(target.repo, list);
  }
  const activeIds: DisabledWorkflowRecord[] = [];
  for (const [repo, items] of byRepo) {
    const listed = JSON.parse(command(['api', `repos/${repo}/actions/workflows?per_page=100`])) as {workflows?: ListedWorkflow[]};
    const workflows = listed.workflows ?? [];
    for (const item of items) {
      const wf = workflows.find(entry => entry.path === item.path);
      if (!wf) throw new Error(`Scheduled workflow ${item.path} is missing from ${repo}`);
      activeIds.push({repo, id: wf.id, path: item.path});
      if (wf.state === 'active') {
        try {
          command(['api', '--method', 'PUT', `repos/${repo}/actions/workflows/${wf.id}/disable`]);
        } catch (error) {
          throw new Error(`Could not disable scheduled workflow ${repo}:${item.path}: ${error instanceof Error ? error.message : 'failed'}`);
        }
        if (!disabled.some(entry => entry.repo === repo && entry.id === wf.id)) {
          disabled.push({repo, id: wf.id, path: item.path});
          writeJson(statePath, {workflows: disabled});
        }
      }
    }
  }
  if (disabled.length) log(`freeze: disabled ${disabled.length} GitHub-scheduled workflow(s).`);
  // Cancel queued/running runs of these workflows and wait for them to finish before copying.
  const cancelledRuns = new Set<string>();
  let loggedWait = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    const busy: string[] = [];
    for (const {repo, id, path} of activeIds) {
      const data = JSON.parse(command(['api', `repos/${repo}/actions/workflows/${id}/runs?per_page=10`])) as {workflow_runs?: WorkflowRun[]};
      const running = (data.workflow_runs ?? []).filter(run => run.status !== 'completed');
      for (const run of running) {
        const key = `${repo}#${run.id}`;
        if (!cancelledRuns.has(key)) {
          cancelledRuns.add(key);
          try {
            command(['api', '--method', 'POST', `repos/${repo}/actions/runs/${run.id}/cancel`]);
          } catch {
            // A run that completed right before cancel stays resolved cleanly on the next poll.
          }
        }
      }
      if (running.length) busy.push(`${repo}:${path.split('/').at(-1)} (${running.map(r => r.id).join(',')})`);
    }
    if (!busy.length) return disabled;
    if (!loggedWait) {
      log(`freeze: cancelling/waiting for active scheduled workflow run(s) to finish: ${busy.join(', ')}`);
      loggedWait = true;
    }
    if (attempt < 59) await delay(10_000);
  }
  throw new Error('Active GitHub-scheduled workflow run(s) did not finish before freeze timeout');
}

export async function restoreScheduledWorkflows(
  directory: string,
  env: Environment,
  command: Gh = gh,
  log: (line: string) => void = line => void process.stdout.write(line + '\n'),
) {
  const statePath = disabledWorkflowsPath(directory, env);
  if (!existsSync(statePath)) return 0;
  const saved = readJson<{workflows: DisabledWorkflowRecord[]}>(statePath).workflows;
  const remaining: DisabledWorkflowRecord[] = [];
  const errors: string[] = [];
  let restored = 0;
  for (const wf of saved) {
    try {
      command(['api', '--method', 'PUT', `repos/${wf.repo}/actions/workflows/${wf.id}/enable`]);
      restored++;
    } catch (error) {
      remaining.push(wf);
      errors.push(`${wf.repo}:${wf.path}: ${error instanceof Error ? error.message : 'failed'}`);
    }
  }
  if (remaining.length) {
    writeJson(statePath, {workflows: remaining});
    throw new Error('Could not restore GitHub-scheduled workflow(s): ' + errors.join('; '));
  }
  rmSync(statePath, {force: true});
  if (restored) log(`Restored ${restored} GitHub-scheduled workflow(s).`);
  return restored;
}
