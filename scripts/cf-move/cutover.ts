import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ApiError, Cloudflare, segment, sleep } from './cloudflare.ts';
import { type Dashboard, type Item } from './discovery.ts';
import { type Environment, environments, type Inventory, zones } from './inventory.ts';
import { selectedZones, type ZoneMap } from './dns.ts';
import { requireId } from './provision.ts';
import { readJson, writeJson } from './files.ts';
import { recoveredOnTarget } from './requeue.ts';

export const phases = [
  'preflight', 'freeze', 'final-data-copy', 'verify-copy', 'registrar',
  'switch-ci-secrets', 'rotate-plain-secrets', 'enable-target-writes', 'auth-release', 'merge-configs', 'qa-deploy-e2e', 'stage-deploy-e2e', 'production-release',
  'recreate-hostnames', 'rebuild-search-and-kv', 'resume-target', 'bridge-source-queues', 'verify-live',
] as const;
type Phase = typeof phases[number];
type State = {
  identity: string;
  env?: Environment;
  completed: Partial<Record<Phase, string>>;
};
export const cutoverHooks = [
  'preflight', 'merge-configs', 'qa-deploy-e2e', 'stage-deploy-e2e', 'production-release',
  'reconcile-target-integrations', 'verify-live', 'retire-r2-objects',
] as const;
type Hook = typeof cutoverHooks[number];
type HookConfig = Partial<Record<Hook, string[]>>;

/** Hooks come only from the repository (scripts/cf-move/hooks.json, reviewed in a PR), never from the synced state. */
export const hooksPath = (repo: string) => join(repo, 'scripts', 'cf-move', 'hooks.json');
const hookEnvKeys = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'RUNNER_TEMP', 'GITHUB_ACTIONS', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT'];

export function loadHooks(repo: string, needed: readonly Hook[], base: NodeJS.ProcessEnv = process.env) {
  const hooks = existsSync(hooksPath(repo)) ? readJson<HookConfig>(hooksPath(repo)) : {};
  for (const name of needed) {
    const command = hooks[name];
    if (!Array.isArray(command) || !command.length || command.some(part => typeof part !== 'string' || !part.length)) {
      throw new Error('Required deployment hook is missing from scripts/cf-move/hooks.json: ' + name);
    }
  }
  return (name: Hook, env: NodeJS.ProcessEnv = {}) => {
    const [program, ...args] = hooks[name]!;
    // Minimal environment: no inherited credentials beyond what the caller passes explicitly.
    const minimal: NodeJS.ProcessEnv = {};
    for (const key of hookEnvKeys) if (base[key]) minimal[key] = base[key];
    // Hooks are committed code that prints progress and errors, never secrets.
    const result = spawnSync(program, args, {cwd: repo, env: {...minimal, ...env}, stdio: ['ignore', 'inherit', 'inherit']});
    if (result.status !== 0) throw new Error('Deployment hook failed: ' + name);
  };
}

export async function runCutover(directory: string, identity: string, tasks: Record<Phase, () => Promise<void | 'paused'>>, env?: Environment) {
  const path = join(directory, 'cutover.json');
  const lockPath = join(directory, 'cutover.lock');
  mkdirSync(directory, {recursive: true, mode: 0o700});
  let lock;
  try {
    lock = openSync(lockPath, 'wx', 0o600);
  } catch {
    throw new Error('Cutover state is locked. Check for an active runner before clearing a stale lock.');
  }
  const log = (phase: Phase, event: string) => appendFileSync(join(directory, 'cutover.jsonl'),
    JSON.stringify({time: new Date().toISOString(), phase, event}) + '\n', {mode: 0o600});
  try {
    const state = existsSync(path) ? readJson<State>(path) : {identity, ...(env ? {env} : {}), completed: {}};
    if (env && !state.env) state.env = env;
    if (state.identity !== identity) throw new Error('Cutover state belongs to another account pair or inventory');
    let gap = false;
    for (const phase of phases) {
      if (!state.completed[phase]) gap = true;
      else if (gap) throw new Error('Cutover state has out-of-order checkpoints');
    }
    for (const phase of phases) {
      if (state.completed[phase]) continue;
      log(phase, 'started');
      try {
        if (await tasks[phase]() === 'paused') {
          log(phase, 'paused');
          return 'paused';
        }
      } catch (error) {
        log(phase, 'failed');
        throw error;
      }
      state.completed[phase] = new Date().toISOString();
      writeJson(path, state);
      log(phase, 'completed');
    }
    return 'completed';
  } finally {
    closeSync(lock);
    unlinkSync(lockPath);
  }
}

export async function registrarActive(target: Cloudflare, attempts = 4, delay = sleep, zoneMap?: ZoneMap) {
  const expected = zoneMap && new Map(Object.values(zoneMap).map(entry => [entry.name, entry.id]));
  if (expected && zones.some(name => !expected.has(name))) throw new Error('Zone map does not cover all six zones');
  for (let attempt = 0; attempt < attempts; attempt++) {
    const rows = await selectedZones(target);
    if (zones.every(name => rows.some(row => row.name === name && row.status === 'active' &&
        (!expected || row.id === expected.get(name))))) return;
    if (attempt < attempts - 1) await delay(15_000);
  }
  return 'paused' as const;
}

export function queueRows(i: Inventory, dashboard: Dashboard) {
  const source = dashboard.results.queues as Item[];
  return i.resources.filter(r => r.kind === 'queue').map(r => {
    const queue = source.find(row => row.queue_name === r.name);
    if (!queue) throw new Error('Source queue is missing from snapshot: ' + r.name);
    return {resource: r, id: requireId(queue, 'queue_id'), inventory: i};
  });
}

function schedulePath(cf: Cloudflare, script: string) {
  return cf.account + '/workers/scripts/' + segment(script) + '/schedules';
}

export async function freeze(source: Cloudflare, entries: {inventory: Inventory; dashboard: Dashboard}[],
  controls: {activate(): Promise<void>; verify(): Promise<void>; seal(): Promise<void>; flush(): Promise<void>; disableWorkflows?: () => Promise<unknown>},
  report: (inventory: Inventory, name: string, count: number) => Promise<void>, delay = sleep,
  log: (line: string) => void = line => void process.stdout.write(line + '\n')) {
  const started = Date.now();
  const phase = (text: string) => log(`freeze: ${text} (${Math.round((Date.now() - started) / 1000)} s)`);
  const queues = entries.flatMap(entry => queueRows(entry.inventory, entry.dashboard));
  const work = entries.flatMap(({inventory, dashboard}) => inventory.workers.map(worker => {
    const snapshot = dashboard.results['schedules/' + worker.name] as {schedules?: {cron: string}[]} | null;
    return {script: worker.name, saved: (snapshot?.schedules ?? []).map(schedule => schedule.cron).sort()};
  }));
  const sourceCrons = async (script: string) => {
    const state = await source.get<{schedules?: {cron: string}[]}>(schedulePath(source, script));
    if (!Array.isArray(state.schedules)) throw new Error('Source schedules are unreadable for ' + script);
    return state.schedules.map(schedule => schedule.cron).sort();
  };
  const scheduled = [];
  for (const {script, saved} of work) {
    const current = await sourceCrons(script);
    if (!current.length) continue;
    if (JSON.stringify(current) !== JSON.stringify(saved)) {
      throw new Error('Source cron settings changed since inventory for ' + script);
    }
    scheduled.push(script);
  }
  await controls.activate();
  await controls.verify();
  phase('maintenance on and verified');
  await controls.disableWorkflows?.();
  for (const script of scheduled) await source.write('PUT', schedulePath(source, script), []);
  phase(`cron triggers cleared on ${scheduled.length} Workers; draining ${queues.filter(q => q.resource.policy !== 'dlq').length} queues`);
  const backlog = async (id: string) => {
    const data = await source.get<{backlog_count: number}>(source.account + '/queues/' + segment(id) + '/metrics');
    if (!Number.isSafeInteger(data.backlog_count) || data.backlog_count < 0) throw new Error('Queue backlog is unknown');
    return data.backlog_count;
  };
  let consecutive = 0;
  for (let attempt = 0; attempt < 120 && consecutive < 3; attempt++) {
    const counts: [string, number][] = [];
    for (const q of queues.filter(q => q.resource.policy !== 'dlq')) counts.push([q.resource.name, await backlog(q.id)]);
    consecutive = counts.every(([, count]) => count === 0) ? consecutive + 1 : 0;
    // Queue names only: which queue holds the drain up.
    const busy = counts.filter(([, count]) => count > 0).map(([name, count]) => name + ' ' + count);
    if (attempt % 4 === 3) phase(`queue backlog ${counts.reduce((sum, [, count]) => sum + count, 0)} message(s)` + (busy.length ? ': ' + busy.join(', ') : ''));
    if (consecutive < 3) await delay(15_000);
  }
  if (consecutive < 3) throw new Error('Source queue backlog did not drain. Maintenance stays on.');
  phase('queues drained');
  for (const q of queues.filter(q => q.resource.policy === 'dlq')) {
    const count = await backlog(q.id);
    if (count) {
      phase(`reporting ${count} dead-letter message(s) in ${q.resource.name}`);
      await report(q.inventory, q.resource.name, count);
    }
  }
  // Error ingest stayed open for the reports above. Close it now: every Worker reports errors through it, and a report
  // accepted after the drain below would stay in the paused source queue.
  await controls.seal();
  phase('error ingest sealed');
  // Reports are written by the admin Errors consumer. Drain again before
  // pausing it so an accepted report is durable in the copied reports DB.
  for (const q of queues.filter(q => q.resource.policy !== 'dlq')) {
    for (let attempt = 0; await backlog(q.id); attempt++) {
      if (attempt === 20) throw new Error('Queue has work after DLQ reporting: ' + q.resource.name);
      await delay(3000);
    }
  }
  for (const q of queues) {
    await source.write('PATCH', source.account + '/queues/' + segment(q.id), {settings: {delivery_paused: true}});
  }
  phase(`paused delivery on ${queues.length} queues; flushing durable counters`);
  // Some messages delay their own delivery (admin jobs up to 12 h, push and caption retries, CMS variants): such a
  // message is invisible to the backlog count until due, so it can show up after the drain. None is lost: the queues
  // stay paused, and after resume-target the cutover bridge sends every one of them to the target (bridge.ts). Queues
  // whose work the target also rebuilds from a copied record say so (requeue.ts RECOVERED).
  const refilled = new Map<string, number>();
  const refill = async (q: typeof queues[number]) => {
    const count = await backlog(q.id);
    if (!count) return;
    const recovery = recoveredOnTarget(q.resource.name) ?? 'the cutover bridge sends them to the target after resume-target';
    if ((refilled.get(q.resource.name) ?? 0) < count) {
      refilled.set(q.resource.name, count);
      phase(`${q.resource.name} holds ${count} delayed message(s) that came due after the drain; ${recovery}`);
    }
  };
  for (const q of queues.filter(q => q.resource.policy !== 'dlq')) await refill(q);
  await controls.flush();
  phase('durable counters flushed');
  await controls.verify();
  for (const {script} of work) {
    if ((await sourceCrons(script)).length) throw new Error('Source cron shutdown did not verify for ' + script);
  }
  for (const {id, resource} of queues) {
    const state = await source.get<{settings?: {delivery_paused?: boolean}}>(source.account + '/queues/' + segment(id));
    if (state.settings?.delivery_paused !== true) throw new Error('Source queue pause did not verify for ' + resource.name);
  }
  for (const q of queues.filter(q => q.resource.policy !== 'dlq')) await refill(q);
  return {refilled: Object.fromEntries(refilled)};
}

export async function restoreCrons(target: Cloudflare, entries: {inventory: Inventory; dashboard: Dashboard}[]) {
  for (const {inventory, dashboard} of entries) {
    for (const worker of inventory.workers) {
      const saved = dashboard.results['schedules/' + worker.name] as {schedules?: {cron: string}[]} | null;
      const schedules = saved?.schedules?.map(({cron}) => ({cron})) ?? [];
      if (schedules.length) await target.write('PUT', schedulePath(target, worker.name), schedules);
    }
  }
}

export async function retire(source: Cloudflare, target: Cloudflare, inventory: Inventory, dashboard: Dashboard,
  state: State, identity: string, hook: ReturnType<typeof loadHooks>) {
  const finished = Date.parse(state.completed['verify-live'] ?? '');
  if (state.identity !== identity || !Number.isFinite(finished) || Date.now() - finished < 30 * 24 * 60 * 60 * 1000) {
    throw new Error('Retirement requires a matching verified cutover at least 30 days ago');
  }
  if (await registrarActive(target, 1) === 'paused') throw new Error('All target zones must remain active before retirement');
  const a = source.account;
  const rows = queueRows(inventory, dashboard);
  for (const r of inventory.resources) {
    let path: string | undefined;
    if (r.kind === 'worker') path = a + '/workers/scripts/' + segment(r.name);
    if (r.kind === 'd1') path = a + '/d1/database/' + segment(r.id!);
    if (r.kind === 'kv') path = a + '/storage/kv/namespaces/' + segment(r.id!);
    if (r.kind === 'queue') path = a + '/queues/' + segment(rows.find(row => row.resource.name === r.name)!.id);
    if (r.kind === 'r2' && r.policy !== 'preserve') {
      path = a + '/r2/buckets/' + segment(r.name);
      if (!await source.optional(path, r.jurisdiction ? {'cf-r2-jurisdiction': r.jurisdiction} : undefined)) continue;
      hook('retire-r2-objects', {CF_MOVE_BUCKET: r.name, CF_MOVE_R2_JURISDICTION: r.jurisdiction ?? 'default'});
    }
    if (!path) continue;
    try {
      await source.write('DELETE', path, undefined, r.jurisdiction ? {'cf-r2-jurisdiction': r.jurisdiction} : undefined);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
  }
}

/**
 * Rehearsal only: undoes freeze() on the source. Clears maintenance, restores the inventoried schedules, resumes
 * queue delivery and verifies ingress is open again. The real cutover never thaws the source.
 */
export async function thaw(source: Cloudflare, entries: {inventory: Inventory; dashboard: Dashboard}[],
  controls: {deactivate(): Promise<void>; verify(): Promise<void>; restoreWorkflows?: () => Promise<unknown>}) {
  const problems: string[] = [];
  const attempt = async (label: string, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      problems.push(label + ': ' + (error instanceof Error ? error.message : 'failed'));
    }
  };
  for (const q of entries.flatMap(entry => queueRows(entry.inventory, entry.dashboard))) {
    await attempt('queue ' + q.resource.name, () =>
      source.write('PATCH', source.account + '/queues/' + segment(q.id), {settings: {delivery_paused: false}}));
  }
  await attempt('schedules', () => restoreCrons(source, entries));
  await attempt('maintenance', () => controls.deactivate());
  await attempt('verify', () => controls.verify());
  await attempt('workflows', () => controls.restoreWorkflows?.() ?? Promise.resolve());
  if (problems.length) throw new Error('Source thaw incomplete: ' + problems.join('; '));
}

export const rehearsalMarker = (directory: string) => join(directory, 'qa', 'rehearsal-active.json');
export const freezeMarker = (directory: string, selected: Environment) => join(directory, selected, 'freezing.json');

export function assertThawEligible(directory: string, selected: Environment): void {
  const cutoverPath = join(directory, 'cutover.json');
  let cutoverMatchesEnv = false;
  if (existsSync(cutoverPath)) {
    const state = readJson<Partial<State>>(cutoverPath);
    // Account-wide cutover runs under MOVE_ENV=prod (recorded as state.env), never authorizing unrelated envs.
    cutoverMatchesEnv = selected === (state.env ?? 'prod');
  }
  const hasMarker =
    existsSync(join(directory, selected, 'frozen.json'))
    || existsSync(freezeMarker(directory, selected))
    || cutoverMatchesEnv;
  if (!hasMarker) {
    throw new Error(`Refusing to thaw ${selected}: no frozen.json, freezing.json, or cutover.json marker found.`);
  }
}

export async function cleanupInterruptedFreezes(
  directory: string,
  thawEnv: (selected: Environment) => Promise<void>,
  log: (line: string) => void = () => {},
): Promise<Environment[]> {
  const thawed: Environment[] = [];
  for (const selected of environments) {
    const hasRehearsal = selected === 'qa' && existsSync(rehearsalMarker(directory));
    if (!hasRehearsal && !existsSync(freezeMarker(directory, selected))) continue;
    await thawEnv(selected);
    if (hasRehearsal) rmSync(rehearsalMarker(directory), {force: true});
    rmSync(freezeMarker(directory, selected), {force: true});
    log(`Thawed ${selected} after an interrupted freeze/rehearsal.`);
    thawed.push(selected);
  }
  return thawed;
}
