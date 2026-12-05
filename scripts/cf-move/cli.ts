import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ApiError, Cloudflare } from './cloudflare.ts';
import { tokenGroupNames } from './tokens.ts';
import { inventory, environments, repositories, zones, type Environment, type Inventory } from './inventory.ts';
import { discover, dashboardSummary, checklist, classifyIssues, type Dashboard } from './discovery.ts';
import { activateR2, provision, type IdMap } from './provision.ts';
import { activateSaas, ensureZones, prepareDns, type DnsReview, type ZoneMap } from './dns.ts';
import { verifyStoreNames } from './secrets.ts';
import { assertRelayVerified, cleanupRelay, relayDryRun, relayPlan, runRelay, wranglerRunner } from './relay.ts';
import { actionsMask, clearD1Checkpoints, clearKvCheckpoints, dataCopy, rcloneProbe, required, resetTargetCopies } from './copy.ts';
import { rewrite } from './rewrite.ts';
import {
  assertThawEligible,
  cleanupInterruptedFreezes,
  cutoverHooks,
  freeze,
  freezeMarker,
  loadHooks,
  phases,
  queueRows,
  registrarActive,
  rehearsalMarker,
  restoreCrons,
  retire,
  runCutover,
  thaw,
} from './cutover.ts';
import { assertBridgeDrained, bridgeRecords, cleanupProbe, closeBridge, openBridge, probeBridge } from './bridge.ts';
import { readJson, writeText, writeJson } from './files.ts';
import { adoptedFromEnv, rotatePlainSecrets, rotationCommand, rotationPlan, writesActionsSecrets } from './plain-secrets.ts';
import { disableScheduledWorkflows, flushCounters, restoreScheduledWorkflows, reviewedAuthRelease, setFreeze, verifyFreeze } from './controls.ts';
import { internalKey, rebuildDerived, reportDlq, secretRotation } from './ops.ts';
import { cleanupProxy, internalAccess, type InternalAccess } from './proxy.ts';
import { assertDeployIsSource, deployAccount, ensureStateBucket, freshSource, metaFile, pullState, pushState, resolveSource, sourcePath, stateClient, type SourceRecord } from './state.ts';
import { droppedFromInventory, keepZoneBound, privateSnapshot } from './snapshot.ts';
import { dnsReviewReport } from './review.ts';
import { recordFlip, retireClient } from './flip.ts';
import { applyInterim, removeInterim, removeInterimBeforeDeploy, sourceResolver } from './interim.ts';
import { captureUnfinishedJobs, requeueJobs } from './requeue.ts';
import { afterFinalCopy, assertFresh, attachDomains, bootstrapWorkers, checkZones, goLivePhases, type GoLivePhase } from './go-live.ts';

const descriptions = {
  inventory: 'Enumerate tracked Wrangler bindings, read the source dashboard, save the private snapshot to the state bucket and publish a redacted summary.',
  provision: 'Create or reuse D1, R2, KV, queues and DLQs, one Secrets Store and Turnstile widgets. Write the target ID map.',
  zones: 'Create or reuse the six target zones as pending (no records). Write the zone map the config rewrite needs.',
  'config-rewrite': 'Replace every source ID in the four repos with its target ID from the committed maps and open four held draft PRs. Runs locally.',
  'secrets-relay': 'Copy every Secrets Store value byte for byte through temporary relay Workers and verify HMAC digests. Cutover generates the plain Worker secrets afresh.',
  'data-copy': 'Copy R2 with Super Slurper or on the runner and verify sizes and SHA-256. In the final pass, also import D1 and copy expiring KV.',
  'dns-review': 'Print the DNS, ruleset, Page Rules inference and discovery-issue review from the private snapshot. Read-only.',
  'dns-prepare': 'Create or reuse the six target zones (pending or active). Copy eligible DNS records, page rules, rulesets and SaaS fallback origins.',
  'dns-interim': 'After an early registrar move: point Worker-served hostnames in the target zones at the source edge (DNS only) until the cutover deploys them. --interim status|all|remove.',
  'freeze/drain': 'Enable maintenance, stop source crons, drain work queues, record DLQs, pause queue delivery and flush durable counters.',
  thaw: 'QA only: undo freeze/drain on the source (resume queue delivery, restore crons, turn off maintenance, verify, and re-enable scheduled workflows).',
  rehearsal: 'QA only: check the cutover bridge on throwaway queues, freeze QA in the source, run the final QA copy into the target, verify, then thaw QA and empty the target D1 and KV copies.',
  cutover: 'Run one account-wide cutover with checkpoints, an owner registrar pause and staged deployment.',
  'go-live': 'Bring one environment up in the target outside the cutover, one phase per run (--phase): stub Workers, custom domains, plain secrets, writes on, hostnames, resume, queue bridge.',
  retire: 'After a verified cutover and 30 days, and once the cutover bridge has drained every source queue, remove only inventory-matched workers, D1, KV, queues and non-evidence R2.',
} as const;
type Step = keyof typeof descriptions;
const allEnvironments = new Set<Step>(['config-rewrite', 'dns-prepare', 'dns-interim', 'dns-review', 'zones', 'cutover']);
const internal = new Set(['state-pull', 'state-push', 'cleanup']);

function configPlan(step: Step, entries: Inventory[], options: {final?: boolean; rclone?: boolean}) {
  const r2 = options.rclone ? 'a byte-for-byte copy on the runner (missing or resized objects only, 10 s stall watchdog, 60 s while listing)' : 'Super Slurper with overwrite=false';
  // Bucket decision (2026-11-30): every non-empty bucket is copied. None is a cache a redeploy rebuilds (OpenNext
  // assets ship with the Worker, not R2); sourcemaps feed error symbolication for clients still on older builds;
  // the CSAM evidence buckets are copied and SHA-256 verified object by object, and nothing at the source is deleted.
  const r2Scope = 'Copy every non-empty bucket (no regenerable build cache on R2; evidence buckets verified per object, source never deleted)';
  const actions = {
    inventory: ['Enumerate config bindings', 'Read source zones, DNS, rules, routing, SaaS, Access, Turnstile, worker secret names, queues, storage metrics and R2 settings', 'Save the private snapshot to the state bucket'],
    provision: ['List or create D1, KV, queues, R2 and Secrets Store', 'Apply R2 CORS, lifecycle and locks and queue retention', 'Create or reuse Turnstile widgets', 'Save id-map.json'],
    zones: zones.map(zone => `Create or reuse pending zone ${zone} (no records)`),
    'config-rewrite': ['Combine the three ID maps and the zone map', ...repositories.map(repo => `Create draft ops/dedicated-cloudflare-config PR in ${repo}`)],
    'secrets-relay': ['Relay and verify every Secrets Store entry through temporary source and target Workers'],
    'data-copy': ['Mint short-lived R2 tokens and derive S3 keys', r2, r2Scope, 'Compare object sizes and streamed SHA-256', ...(options.final ? ['Import every D1 snapshot (databases with FTS tables read row by row) and compare per-table counts', 'Record unfinished admin jobs for the re-queue', 'Copy designated KV including metadata and expiration'] : [])],
    'dns-review': ['Summarise records, proxied flags, coverage, rulesets and discovery issues'],
    'dns-prepare': zones.map(zone => `Prepare ${zone}: pending or active zone, reviewed DNS and rules, SaaS fallback`),
    'dns-interim': ['status: DNS-only A and AAAA for status.alummahnow.net at the source edge addresses', 'all: the same for every proxied source hostname', 'remove: delete the interim records and restore the placeholders they replaced', 'Record every interim record id in the private state'],
    'freeze/drain': ['Enable and verify maintenance', 'Disable GitHub-scheduled workflows and cancel active runs', 'Clear source schedules', 'Drain work queues and record DLQ backlog', 'Seal error ingest', 'Pause deliveries', 'Flush durable counters'],
    thaw: ['Resume queue delivery', 'Restore source schedules', 'Turn off and verify maintenance', 'Restore GitHub-scheduled workflows'],
    rehearsal: ['Check the cutover bridge on throwaway probe queues', 'Freeze QA in the source', 'Final QA copy: R2, D1, KV', 'Verify counts and checksums', 'Thaw QA in the source', 'Empty target D1 and KV copies'],
    cutover: phases.map(phase => phase === 'final-data-copy' ? phase + ' using ' + r2 : phase),
    'go-live': goLivePhases.map(phase => phase + (afterFinalCopy.includes(phase) ? ' (needs the verified final copy)' : '')),
    retire: ['Validate matching completed cutover and 30-day wait', 'Check the cutover bridge ran 13 h and every bridged source queue is empty', 'Delete only approved workers, D1, KV, queues and non-evidence R2', 'Remove the bridge Worker and revoke its target token'],
  }[step];
  return {
    step, description: descriptions[step], actions,
    environments: entries.map(item => ({
      env: item.env,
      resources: item.resources.map(({kind, name, id, policy}) => ({kind, name, id, policy})),
    })),
  };
}

type Entry = {inventory: Inventory; dashboard: Dashboard};
function loadMaps(directory: string, entries: Entry[], target: Cloudflare) {
  return entries.map(({inventory, dashboard}) => {
    const map = readJson<IdMap>(join(directory, inventory.env, 'id-map.json'));
    if (map.env !== inventory.env || map.targetAccount !== target.id || map.sourceAccount !== dashboard.sourceAccount || map.version !== 1) {
      throw new Error('ID map account or environment mismatch for ' + inventory.env);
    }
    return map;
  });
}

function accountIdentity(entries: Entry[], source: Cloudflare, target: Cloudflare) {
  return createHash('sha256').update(JSON.stringify({
    source: source.id, target: target.id, entries: entries.map(entry => entry.inventory),
  })).digest('hex');
}

function inActions() {
  return process.env.GITHUB_ACTIONS === 'true' && Boolean(process.env.GITHUB_RUN_ID);
}

const log = (line: string) => void process.stdout.write(line + '\n');
const runId = () => (process.env.GITHUB_RUN_ID ?? 'local') + '-' + (process.env.GITHUB_RUN_ATTEMPT ?? '1');
/** The committed, PR-reviewed review (record and ruleset ids, reasons). Never read from the synced state. */
function loadReview(_directory: string, root: string): DnsReview {
  return readJson<DnsReview>(join(root, 'AlUmmahNow', 'scripts', 'cf-move', 'dns-review.json'));
}
function optionalReview(directory: string, root: string): DnsReview | undefined {
  try {
    return loadReview(directory, root);
  } catch {
    return undefined;
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      env: {type: 'string'}, 'dry-run': {type: 'boolean'}, confirm: {type: 'string'}, help: {type: 'boolean'},
      'repos-dir': {type: 'string'}, 'state-dir': {type: 'string'}, 'out-dir': {type: 'string'}, maps: {type: 'string'},
      final: {type: 'boolean'}, rclone: {type: 'boolean'}, step: {type: 'string'}, interim: {type: 'string'},
      phase: {type: 'string'}, 'defer-buckets': {type: 'string'},
    },
  });
  if (values.help) {
    process.stdout.write('pnpm cf-move <step> --env qa|stage|prod [--dry-run]\n' +
      Object.entries(descriptions).map(([step, description]) => `  ${step}   ${description}`).join('\n') + '\n');
    return;
  }
  const command = positionals[0] === 'freeze' ? 'freeze/drain' : positionals[0];
  const env = values.env as Environment;
  if (positionals.length !== 1 || !(Object.hasOwn(descriptions, command) || internal.has(command)) || !environments.includes(env)) {
    throw new Error('Usage: pnpm cf-move <step> --env qa|stage|prod [--dry-run]. See --help.');
  }
  const root = resolve(values['repos-dir'] ?? process.env.CF_MOVE_REPOS_DIR ?? '..');
  const directory = resolve(values['state-dir'] ?? process.env.CF_MOVE_STATE_DIR ?? '.cf-move-state');
  const out = resolve(values['out-dir'] ?? '.cf-move');

  // State sync around each job: pull under a lock, push (and unlock) afterwards, also after a failure.
  if (command === 'state-pull' || command === 'state-push') {
    if (!inActions()) throw new Error('State sync runs in the approved GitHub Actions workflow');
    const target = new Cloudflare(required('CF_MOVE_TARGET_ACCOUNT_ID'), required('CF_MOVE_TARGET_API_TOKEN'));
    const meta = metaFile(resolve(process.env.RUNNER_TEMP ?? '.'));
    if (command === 'state-push' && !existsSync(meta)) {
      log('No state was pulled; nothing to push.');
      return;
    }
    if (command === 'state-pull') await ensureStateBucket(target);
    const {s3, close} = await stateClient(target, required('CF_MOVE_TARGET_API_TOKEN'), runId(), actionsMask);
    try {
      if (command === 'state-pull') {
        const count = await pullState(s3, directory, meta, {run: runId(), step: values.step ?? 'unknown', env});
        log(`Pulled ${count} state files under lock ${runId()}.`);
      } else {
        const {changed, removed} = await pushState(s3, directory, meta);
        log(`Pushed state: ${changed} changed, ${removed} removed. Lock released.`);
      }
    } finally {
      await close();
    }
    return;
  }

  const step = command as Step;
  const envs = allEnvironments.has(step) ? environments : [env];
  if (values['dry-run'] && step === 'secrets-relay') {
    // Reads local files only. With the pulled private snapshot the plan lists every store entry.
    const snapshot = join(directory, env, 'dashboard.private.json');
    const mapPath = join(directory, env, 'id-map.json');
    const entry = existsSync(snapshot) ? readJson<Entry>(snapshot) : {inventory: inventory(root, env), dashboard: undefined};
    const plan = relayPlan([entry], existsSync(mapPath) ? readJson<IdMap>(mapPath) : undefined);
    process.stdout.write(JSON.stringify({...relayDryRun(plan, Boolean(entry.dashboard)), description: descriptions[step]}, null, 2) + '\n');
    return;
  }
  if (values['dry-run'] && step === 'dns-review') {
    const entries = envs.map(selected => readJson<Entry>(join(directory, selected, 'dashboard.private.json')));
    // The full review (record contents, rule expressions) stays in the private state bucket; the log gets the redacted one.
    writeText(join(directory, 'dns-review-report.md'), dnsReviewReport(entries, optionalReview(directory, root), {full: true}) + '\n');
    process.stdout.write(dnsReviewReport(entries, optionalReview(directory, root), {full: false}) + '\n');
    return;
  }
  if (values['dry-run']) {
    const inventories = envs.map(selected => inventory(root, selected));
    process.stdout.write(JSON.stringify(configPlan(step, inventories, values), null, 2) + '\n');
    return;
  }
  if (step === 'dns-review') throw new Error('dns-review is read-only: run it with --dry-run');

  if (step !== 'config-rewrite' && !inActions()) throw new Error('Live Cloudflare operations require the approved GitHub Actions workflow');
  const targetToken = step === 'config-rewrite' ? '' : required('CF_MOVE_TARGET_API_TOKEN');
  const confirm = `${step === 'retire' ? 'RETIRE' : 'APPLY'} ${step} ${env}`;
  if (step !== 'inventory' && !internal.has(command) && values.confirm !== confirm) throw new Error('Confirmation required: ' + confirm);
  if (allEnvironments.has(step) && env !== 'prod') throw new Error(step + ' is account-wide. Select --env prod.');

  if (step === 'config-rewrite') {
    // Needs only the committed maps (IDs, not secrets) and local clones; the held PRs are opened with the local gh.
    const mapsDir = resolve(values.maps ?? join(root, 'AlUmmahNow', 'scripts', 'cf-move', 'id-maps'));
    const maps = environments.map(selected => readJson<IdMap>(join(mapsDir, selected + '.json')));
    const zoneMap = readJson<ZoneMap>(join(mapsDir, 'zone-map.json'));
    const zoneIds = Object.fromEntries(Object.entries(zoneMap).map(([old, row]) => [old, row.id]));
    if (Object.keys(zoneIds).length !== zones.length) throw new Error('The zone map must cover all six zones');
    for (const url of rewrite(root, maps, zoneIds, true)) log(url);
    return;
  }

  const target = new Cloudflare(required('CF_MOVE_TARGET_ACCOUNT_ID'), targetToken);
  refusedBy = target;
  if (step === 'cleanup') {
    // Backstop for the workflow's always() step: deletes relay and proxy Workers and revokes a relay token recorded in state.
    const recorded = readJson<SourceRecord>(sourcePath(directory));
    const sourceToken = process.env.CF_MOVE_SOURCE_API_TOKEN || required('CLOUDFLARE_API_TOKEN');
    const source = new Cloudflare(recorded.account, sourceToken, fetch, undefined, true);
    const wrangler = wranglerRunner({source: {account: recorded.account, token: sourceToken}, target: {account: target.id, token: targetToken}});
    if (existsSync(join(directory, 'secrets-relay', 'pending.json'))) await cleanupRelay(directory, {source, target}, {wrangler, log});
    await cleanupProxy(directory, source, wrangler);
    // A rehearsal's bridge probe left behind. The cutover's own bridge stays until retire.
    for (const name of bridgeRecords(directory).filter(name => name.startsWith('probe-'))) {
      await cleanupProbe({source: new Cloudflare(recorded.account, sourceToken), target, log}, directory, name.slice('probe-'.length));
    }
    const writer = new Cloudflare(recorded.account, sourceToken);
    await cleanupInterruptedFreezes(directory, async selected => {
      const frozenEntries = [readJson<Entry>(join(directory, selected, 'dashboard.private.json'))];
      await thaw(writer, frozenEntries, {
        deactivate: () => setFreeze(writer, frozenEntries, false),
        verify: () => verifyFreeze(frozenEntries, false, undefined, undefined, undefined, process.env.CF_MOVE_SOURCE_INGRESS === 'closed'),
        restoreWorkflows: () => restoreScheduledWorkflows(directory, selected, undefined, log),
      });
    }, log);
    return;
  }
  // Fresh mode: QA or stage comes up empty, and the old account is never read (go-live.ts assertFresh).
  const fresh = process.env.CF_MOVE_FRESH === 'true';
  if (fresh) assertFresh(env, step, (values.phase ?? '').split(',').map(name => name.trim()));
  const resolved = fresh ? freshSource(directory) : await resolveSource(directory, target.id);
  if (fresh) log(`Fresh ${env}: the old account is not read; nothing is copied, frozen or bridged.`);
  if (!resolved.recorded) log(`Recorded source account and token id ${resolved.tokenId} in state.`);
  const source = resolved.client;
  const current = join(directory, env);

  if (step === 'inventory') {
    const i = inventory(root, env);
    const reader = new Cloudflare(source.id, resolved.token, fetch, undefined, true);
    const fresh = await discover(reader, i);
    const earlierPath = join(current, 'dashboard.private.json');
    const earlier = existsSync(earlierPath) ? readJson<Entry>(earlierPath) : undefined;
    const frozen = ['frozen.json', 'freezing.json'].some(marker => existsSync(join(current, marker)));
    const merged = earlier ? keepZoneBound(earlier.dashboard, fresh, i.zones, frozen) : undefined;
    const dropped = merged ? droppedFromInventory(earlier!.inventory, i) : [];
    if (dropped.length) throw new Error('The configs no longer hold what the earlier snapshot moved: ' + dropped.join(', '));
    if (merged) log(`${frozen ? `${env} is frozen` : 'The zones have left the source account'}: the earlier ${env} snapshot stays as recorded, and only what it lacks is added.`);
    const dashboard = merged ?? fresh;
    const summary = dashboardSummary(i, dashboard);
    const review = optionalReview(directory, root);
    const classified = classifyIssues(dashboard, review?.resolutions);
    writeJson(join(out, env, 'inventory.json'), {...i, dashboard: summary,
      issueClassification: {
        resolved: classified.resolved.map(({label, reason}) => ({label, reason})),
        open: classified.open.map(({label}) => label), blocking: classified.blocking.map(({label}) => label),
      }});
    writeText(join(out, env, 'checklist.md'), checklist(i, summary));
    const bound = new Set(environments.flatMap(selected => inventory(root, selected).workers.flatMap(worker => worker.storeSecrets)));
    privateSnapshot(current, i, dashboard, bound, Boolean(merged));
    log(`Wrote ${env} inventory. Discovery issues: ${dashboard.issues.length} (${classified.resolved.length} resolved, ` +
      `${classified.open.length} open, ${classified.blocking.length} blocking).`);
    for (const issue of classified.open) log(`  open: ${issue.label}`);
    return;
  }

  const review = optionalReview(directory, root);
  const loadEntry = (selected: Environment) => {
    const entry = readJson<Entry>(join(directory, selected, 'dashboard.private.json'));
    if (entry.inventory.env !== selected || entry.dashboard.sourceAccount !== source.id) {
      throw new Error('Source dashboard snapshot belongs to another account or environment for ' + selected);
    }
    const {blocking} = classifyIssues(entry.dashboard, review?.resolutions);
    if (blocking.length) throw new Error('Source dashboard snapshot has blocking discovery issues for ' + selected + ': ' + blocking.map(i => i.label).join(', '));
    // Every D1 database is copied (inventory.ts). A snapshot taken before that rule marks the search DB "rebuild":
    // the production one did, and the final copy of 2026-12-05 (run 47528231249) left it out.
    for (const resource of entry.inventory.resources) {
      if (resource.kind === 'd1' && resource.policy !== 'copy') {
        log(`The ${selected} snapshot marks D1 ${resource.name} "${resource.policy}": it is copied like every D1 database.`);
        resource.policy = 'copy';
      }
    }
    return entry;
  };
  const entries = envs.map(loadEntry);
  if (step === 'provision') {
    // Fresh: the configs as they are now, so a resource newer than the snapshot is provisioned too.
    const map = await provision(target, fresh ? inventory(root, env) : entries[0].inventory, entries[0].dashboard, {fresh});
    writeJson(join(current, 'id-map.json'), map);
    writeJson(join(out, 'id-maps', env + '.json'), map);
    log(`Provisioned ${env}: ${Object.keys(map.ids).length} IDs, ${Object.keys(map.queues).length} queues, ${Object.keys(map.widgets).length} widgets.`);
    return;
  }
  if (step === 'zones') {
    const zoneMap = await ensureZones(target, entries[0].dashboard);
    writeJson(join(directory, 'zone-map.json'), zoneMap);
    writeJson(join(out, 'id-maps', 'zone-map.json'), zoneMap);
    log('Pending target zones: ' + Object.values(zoneMap).map(zone => zone.name).join(', '));
    return;
  }
  if (step === 'dns-prepare') {
    const zoneMap = await prepareDns(target, entries.map(entry => entry.dashboard), loadReview(directory, root), log);
    writeJson(join(directory, 'zone-map.json'), zoneMap);
    writeJson(join(out, 'id-maps', 'zone-map.json'), zoneMap);
    return;
  }
  if (step === 'dns-interim') {
    const mode = values.interim ?? 'status';
    if (mode === 'remove') await removeInterim(target, directory, environments, log);
    else if (mode === 'status' || mode === 'all') {
      await applyInterim(target, entries[0].dashboard, directory, sourceResolver(entries[0].dashboard),
        {only: mode === 'status' ? ['status.alummahnow.net'] : undefined, log});
    } else throw new Error('Unknown --interim mode. Use status, all or remove.');
    return;
  }
  const sourceWrangler = () => wranglerRunner({source: {account: source.id, token: resolved.token}, target: {account: target.id, token: targetToken}});
  const storeOf = (i: Inventory) => {
    const store = i.resources.find(r => r.kind === 'store')?.id;
    if (!store) throw new Error('No Secrets Store in the ' + i.env + ' inventory');
    return store;
  };
  const withInternal = async <T>(work: (access: Map<Environment, InternalAccess>) => Promise<T>) => {
    const access = new Map<Environment, InternalAccess>();
    try {
      for (const {inventory: i} of entries) {
        access.set(i.env, await internalAccess(directory, source, i, storeOf(i), runId() + '-' + i.env, sourceWrangler()));
      }
      return await work(access);
    } finally {
      for (const item of access.values()) await item.close();
    }
  };
  const wfEnv = allEnvironments.has(step) ? 'prod' : env;
  // After an early registrar move the source zones are off Cloudflare's edge: nothing reaches the source Workers
  // through their hostnames, so a host that no longer answers as the application counts as closed.
  const sourceClosed = process.env.CF_MOVE_SOURCE_INGRESS === 'closed';
  if (sourceClosed) log('Source ingress is treated as closed: a hostname that no longer answers as the application passes the maintenance check.');
  const sourceState = (active: boolean) => verifyFreeze(entries, active, undefined, undefined, undefined, sourceClosed);
  const controlsFor = (access: Map<Environment, InternalAccess>) => ({
    activate: () => setFreeze(source, entries, true),
    seal: () => setFreeze(source, entries, 'sealed'),
    deactivate: () => setFreeze(source, entries, false),
    verify: () => sourceState(true),
    disableWorkflows: () => disableScheduledWorkflows(directory, wfEnv, envs, undefined, undefined, log),
    restoreWorkflows: () => restoreScheduledWorkflows(directory, wfEnv, undefined, log),
    flush: async () => {
      for (const {inventory} of entries) {
        const item = access.get(inventory.env)!;
        await flushCounters(source, inventory, item.key, item.request);
      }
    },
  });
  const dlq = (access: Map<Environment, InternalAccess>, migration: string) => (i: Inventory, queue: string, count: number) => {
    const item = access.get(i.env)!;
    return reportDlq(source, i, queue, count, migration, item.key, item.request);
  };
  if (step === 'freeze/drain') {
    if (env !== 'qa' && process.env.CF_MOVE_ALLOW_FREEZE !== env) throw new Error('freeze/drain outside the cutover is QA only');
    writeJson(freezeMarker(directory, env), {run: runId(), at: new Date().toISOString()});
    await withInternal(async access => {
      await freeze(source, entries, controlsFor(access), dlq(access, runId()));
    });
    writeJson(join(current, 'frozen.json'), {sourceAccount: source.id, env, at: new Date().toISOString()});
    rmSync(freezeMarker(directory, env), {force: true});
    return;
  }
  if (step === 'thaw') {
    if (env !== 'qa' && process.env.CF_MOVE_ALLOW_FREEZE !== env) throw new Error('thaw outside the cutover is QA only');
    assertThawEligible(directory, env);
    await thaw(source, entries, {
      deactivate: () => setFreeze(source, entries, false),
      verify: () => sourceState(false),
      restoreWorkflows: () => restoreScheduledWorkflows(directory, wfEnv, undefined, log),
    });
    rmSync(freezeMarker(directory, env), {force: true});
    rmSync(join(current, 'frozen.json'), {force: true});
    log(`Thawed ${env} and restored scheduled workflows.`);
    return;
  }
  if (step === 'retire') {
    const all = environments.map(loadEntry);
    // A short-lived token minted from the source token for this run when it can mint, else the source token itself.
    const retiring = await retireClient(source, runId(), actionsMask, log, resolved.token);
    const retireHook = loadHooks(join(root, 'AlUmmahNow'), ['retire-r2-objects']);
    // The hook empties a bucket with S3 keys derived from the retire token; it gets nothing else.
    const hook: typeof retireHook = (name, env = {}) => retireHook(name, {...env, CF_MOVE_SOURCE_ACCOUNT_ID: source.id,
      CF_MOVE_R2_KEY: retiring.s3?.accessKeyId, CF_MOVE_R2_SECRET: retiring.s3?.secretAccessKey});
    try {
      // Delayed messages keep coming due in the paused source queues after the cutover; the bridge sends them to the
      // target. Nothing is deleted until every bridged queue is empty and the bridge outlived the longest delay.
      await assertBridgeDrained(retiring.client, directory, env);
      await retire(retiring.client, target, entries[0].inventory, entries[0].dashboard,
        readJson(join(directory, 'cutover.json')), accountIdentity(all, source, target), hook);
      await closeBridge({source: retiring.client, target, log}, directory, env);
    } finally {
      await retiring.close();
    }
    return;
  }
  const maps = loadMaps(directory, entries, target);
  const tokens = {source: resolved.token, target: targetToken};
  if (step === 'secrets-relay') {
    // The relay deploys into the recorded source: with the CI credentials before their switch, afterwards with
    // CF_MOVE_SOURCE_ACCOUNT_ID and the source token resolved above (CF_MOVE_SOURCE_API_TOKEN, or a CI token covering both).
    assertDeployIsSource(directory, deployAccount());
    const deployToken = resolved.token;
    const relaySource = new Cloudflare(source.id, deployToken, fetch, undefined, true);
    const wrangler = wranglerRunner({source: {account: source.id, token: deployToken}, target: {account: target.id, token: targetToken}});
    // The relay Worker gets only a token minted for this run (Secrets Store writes on the target, 2 hours),
    // never the migration token. Minting failure fails the step.
    await runRelay({
      directory, plan: relayPlan([entries[0]], maps[0]), source: relaySource, target,
      credentials: {digestKey: required('CF_MOVE_RELAY_DIGEST_KEY'), relayAuth: required('CF_MOVE_RELAY_AUTH')},
      run: runId(), deps: {wrangler},
    });
    return;
  }
  if (step === 'data-copy') {
    if (values.final) {
      const state = readJson<{env: string; sourceAccount: string}>(join(current, 'frozen.json'));
      if (state.sourceAccount !== source.id || state.env !== env) throw new Error('Final copy requires a matching source freeze');
    }
    // A final pass repairs and prunes the target from the source. Once the target takes writes that would undo them.
    const live = join(current, 'go-live.json');
    if (values.final && existsSync(live) && readJson<{phase: string}[]>(live).some(row => row.phase === 'enable-target-writes')) {
      throw new Error('The target of ' + env + ' already takes writes: a final copy would overwrite and delete what it wrote. Copy deferred buckets with the side job instead.');
    }
    const defer = (values['defer-buckets'] ?? '').split(',').map(name => name.trim()).filter(Boolean);
    const report = await dataCopy(source, target, tokens, entries[0].inventory, maps[0], join(current, values.final ? 'final' : 'initial'),
      {final: Boolean(values.final), fallback: Boolean(values.rclone), run: runId(), probe: values.final ? undefined : rcloneProbe, defer});
    writeJson(join(out, env, 'data-copy.json'), report);
    // Before any target Worker runs: the unfinished admin jobs that get one delivery when the target resumes.
    if (values.final) await captureUnfinishedJobs(target, entries[0].inventory, maps[0], join(current, 'final'), log);
    return;
  }
  if (step === 'rehearsal') {
    if (env !== 'qa') throw new Error('The rehearsal runs against QA only');
    const timings: Record<string, string> = {start: new Date().toISOString()};
    const directoryFor = join(current, 'rehearsal');
    let failure: unknown;
    let copied: unknown;
    let refilled: Record<string, number> = {};
    let requeue: number | undefined;
    // A rehearsal copies into empty target D1 and KV. An earlier rehearsal that failed may have left them partly
    // filled, so they are emptied (and their checkpoints forgotten) before QA is touched; a failure here leaves QA alone.
    await resetTargetCopies(target, entries[0].inventory, maps[0], log);
    const staleD1 = clearD1Checkpoints(directoryFor);
    const staleKv = clearKvCheckpoints(directoryFor);
    if (staleD1 || staleKv) log(`Cleared ${staleD1} D1 and ${staleKv} KV checkpoint(s) of an earlier rehearsal.`);
    // The cutover bridge end to end on throwaway queues, before QA is frozen.
    await probeBridge({source, target, wrangler: sourceWrangler(), mask: actionsMask, log}, directory, env, runId());
    timings.bridgeProbe = new Date().toISOString();
    await withInternal(async access => {
      const controls = controlsFor(access);
      try {
        writeJson(rehearsalMarker(directory), {run: runId(), at: new Date().toISOString()});
        refilled = (await freeze(source, entries, controls, dlq(access, 'rehearsal-' + runId()))).refilled;
        timings.frozen = new Date().toISOString();
        copied = await dataCopy(source, target, tokens, entries[0].inventory, maps[0], directoryFor,
          {final: true, fallback: Boolean(values.rclone), run: runId()});
        timings.copied = new Date().toISOString();
        // The cutover's re-queue list, read from the copy. The rehearsal sends nothing: no target consumer runs yet,
        // and a message left on a target queue would reach the real cutover's copy.
        requeue = (await captureUnfinishedJobs(target, entries[0].inventory, maps[0], directoryFor, log)).length;
        await controls.verify();
        timings.verified = new Date().toISOString();
      } catch (error) {
        failure = error;
      } finally {
        try {
          await thaw(source, entries, {
            deactivate: controls.deactivate,
            verify: () => verifyFreeze(entries, false),
            restoreWorkflows: controls.restoreWorkflows,
          });
          rmSync(rehearsalMarker(directory), {force: true});
          timings.thawed = new Date().toISOString();
        } catch (error) {
          failure ??= error;
          log('QA thaw failed: ' + (error instanceof Error ? error.message : 'unknown'));
        }
      }
    });
    try {
      await resetTargetCopies(target, entries[0].inventory, maps[0], log);
      timings.targetReset = new Date().toISOString();
    } catch (error) {
      // Logged even after another failure, which it would otherwise hide; the next rehearsal resets again first.
      log('Target reset failed: ' + (error instanceof Error ? error.message : 'unknown'));
      failure ??= error;
    }
    const report = {env, sourceAccount: source.id, targetAccount: target.id, ok: !failure,
      error: failure instanceof Error ? failure.message : failure ? 'unknown' : undefined, timings, refilled, requeue, copied};
    writeJson(join(current, 'rehearsal.json'), report);
    writeJson(join(out, env, 'rehearsal.json'), report);
    if (failure) throw failure;
    return;
  }
  // Cutover.
  const zoneMap = readJson<ZoneMap>(join(directory, 'zone-map.json'));
  const runHook = loadHooks(join(root, 'AlUmmahNow'), cutoverHooks.filter(name => name !== 'retire-r2-objects'));
  // Hooks get only the GitHub token. The held PRs are pinned in the committed id-maps/config-prs.json.
  const hook = (name: Parameters<typeof runHook>[0]) => runHook(name, {GH_TOKEN: required('GH_TOKEN')});
  const identity = accountIdentity(entries, source, target);
  const tasks = {
    preflight: async () => {
      for (const item of entries) {
        const {open} = classifyIssues(item.dashboard, review?.resolutions);
        if (open.length) throw new Error('Unresolved discovery issues for ' + item.inventory.env + ': ' + open.map(i => i.label).join(', '));
      }
      secretRotation(required('CF_MOVE_GH_ORG_ADMIN_TOKEN'));
      await sourceState(false);
      for (const [index, item] of entries.entries()) await verifyStoreNames(target, item.inventory, item.dashboard, maps[index]);
      // Names alone cannot prove the values. The relay report must show every store name byte-identical.
      assertRelayVerified(directory, relayPlan(entries, maps[0]), target.id);
      hook('preflight');
    },
    freeze: async () => {
      await withInternal(access => freeze(source, entries, controlsFor(access), dlq(access, identity)));
    },
    'final-data-copy': async () => {
      for (const [index, entry] of entries.entries()) {
        await dataCopy(source, target, tokens, entry.inventory, maps[index], join(directory, entry.inventory.env, 'final'),
          {final: true, fallback: Boolean(values.rclone), run: runId()});
        // Before any target Worker runs: the unfinished admin jobs that resume-target gives a delivery.
        await captureUnfinishedJobs(target, entry.inventory, maps[index], join(directory, entry.inventory.env, 'final'), log);
      }
    },
    'verify-copy': async () => {
      await sourceState(true);
      for (const entry of entries) {
        const report = readJson<{final: boolean; sourceAccount: string; targetAccount: string; env: Environment; verify: unknown[]}>(
          join(directory, entry.inventory.env, 'final', 'verified-data.json'));
        const expected = entry.inventory.resources.filter(r => r.kind === 'r2' || (r.kind === 'd1' || r.kind === 'kv') && r.policy === 'copy').length;
        if (!report.final || report.sourceAccount !== source.id || report.targetAccount !== target.id || report.env !== entry.inventory.env ||
            report.verify.length !== expected) throw new Error('Final data verification is incomplete for ' + entry.inventory.env);
      }
    },
    registrar: () => registrarActive(target, undefined, undefined, zoneMap),
    'switch-ci-secrets': async () => {
      recordFlip(directory);
      secretRotation(required('CF_MOVE_GH_ORG_ADMIN_TOKEN'))({account: target.id, token: targetToken});
    },
    'rotate-plain-secrets': async () => {
      // Fresh: the configs as they are now (the snapshot may predate a Worker), and every client secret is set anew.
      const plans = entries.map(({inventory: i}, index) => rotationPlan(root, fresh ? inventory(root, i.env) : i, maps[index], {fresh}));
      // Production updates no Actions secret (only QA and stage carry test secrets), so the workflow token is enough there.
      // QA and stage need none either when the workflow hands the values CI holds (CF_MOVE_ADOPT_<NAME>, plain-secrets.ts).
      const adopted = adoptedFromEnv();
      const updatesActions = writesActionsSecrets(plans, adopted);
      const rotate = rotationCommand(root, target, targetToken,
        updatesActions ? required('CF_MOVE_GH_TOKEN') : process.env.CF_MOVE_GH_TOKEN || required('GH_TOKEN'));
      for (const plan of plans) await rotatePlainSecrets(target, plan, rotate, undefined, adopted);
    },
    // Release smoke and E2E need to make writes. Source stays frozen after
    // registrar activation; only the verified target copy is unlocked.
    'enable-target-writes': () => setFreeze(target, entries, false, maps),
    'auth-release': reviewedAuthRelease,
    'merge-configs': async () => hook('merge-configs'),
    'qa-deploy-e2e': async () => hook('qa-deploy-e2e'),
    'stage-deploy-e2e': async () => hook('stage-deploy-e2e'),
    'production-release': async () => hook('production-release'),
    'recreate-hostnames': async () => {
      await activateSaas(target, entries[0].dashboard, zoneMap);
      await activateR2(target, entries, maps, zoneMap);
      hook('reconcile-target-integrations');
    },
    'rebuild-search-and-kv': async () => {
      await verifyFreeze(entries, false);
      for (const [index, item] of entries.entries()) {
        await rebuildDerived(root, item.inventory, target, maps[index], targetToken, internalKey(item.inventory.env));
      }
    },
    'resume-target': async () => {
      await restoreCrons(target, entries);
      await restoreScheduledWorkflows(directory, wfEnv, undefined, log);
      await verifyFreeze(entries, false);
      // Delayed admin-job messages stayed in the paused source queues: each unfinished job gets one delivery here.
      for (const [index, entry] of entries.entries()) {
        await requeueJobs(target, entry.inventory, maps[index], join(directory, entry.inventory.env, 'final'), log);
      }
    },
    // Every message still in a paused source queue, delayed ones included as they come due, goes to the same target
    // queue. Cloudflare cannot count delayed messages, so the bridge runs until retire checks it has drained.
    'bridge-source-queues': async () => {
      for (const [index, entry] of entries.entries()) {
        const queues = queueRows(entry.inventory, entry.dashboard).filter(q => q.resource.policy !== 'dlq').map(q => {
          const targetId = maps[index].queues[q.resource.name];
          if (!targetId) throw new Error('Unmapped queue ' + q.resource.name);
          return {name: q.resource.name, sourceId: q.id, targetId};
        });
        await openBridge({source, target, wrangler: sourceWrangler(), mask: actionsMask, log}, directory, entry.inventory.env, queues,
          {run: runId()});
      }
    },
    'verify-live': async () => hook('verify-live'),
  };
  if (step === 'go-live') {
    // One phase, or several separated by commas: they run in the order given and stop at the first failure.
    const selected = (values.phase ?? '').split(',').map(name => name.trim()).filter(Boolean) as GoLivePhase[];
    if (!selected.length || selected.some(phase => !goLivePhases.includes(phase))) {
      throw new Error('Unknown --phase. Use one or more of: ' + goLivePhases.join(', '));
    }
    if (!fresh && selected.some(phase => afterFinalCopy.includes(phase))) {
      const copied = join(current, 'final', 'verified-data.json');
      if (!existsSync(copied) || !readJson<{final?: boolean}>(copied).final) {
        throw new Error('This phase needs the verified final copy of ' + env + '. Run freeze/drain and data-copy (final) first.');
      }
    }
    const work: Record<GoLivePhase, () => Promise<unknown>> = {
      'bootstrap-workers': async () => {
        await removeInterim(target, directory, [env], log);
        await bootstrapWorkers(target, entries[0].inventory, sourceWrangler(), log);
      },
      'attach-domains': async () => {
        await checkZones(target, zoneMap, log);
        await attachDomains(target, entries[0].inventory, entries[0].dashboard, zoneMap, log);
      },
      'rotate-plain-secrets': tasks['rotate-plain-secrets'],
      'enable-target-writes': tasks['enable-target-writes'],
      // R2 custom domains first: they serve media. The SaaS check wants every zone active and comes last.
      'recreate-hostnames': async () => {
        await activateR2(target, entries, maps, zoneMap);
        if ((await checkZones(target, zoneMap, log)).length) log('SaaS hostnames are checked once every zone is active: run recreate-hostnames again then.');
        else await activateSaas(target, entries[0].dashboard, zoneMap);
      },
      // The cutover's resume without two things. The GitHub-scheduled workflows the freeze disabled stay off: until
      // the CI credentials point at the target they would read and clean the frozen source (restore-workflows turns
      // them back on). And a hostname in a zone that is not active yet cannot answer, so only hostnames that do
      // answer must report maintenance off.
      'resume-target': async () => {
        await restoreCrons(target, entries);
        const pending = await checkZones(target, zoneMap, log);
        const absent = await verifyFreeze(entries, false, undefined, undefined, undefined, pending.length > 0, true);
        if (absent.length) log(`No maintenance endpoint, so no write freeze to lift (a release older than it): ${absent.join(', ')}`);
        // A fresh environment copied no admin job, so there is none to give a delivery.
        if (!fresh) {
          for (const [index, entry] of entries.entries()) {
            await requeueJobs(target, entry.inventory, maps[index], join(directory, entry.inventory.env, 'final'), log);
          }
        }
        log('GitHub-scheduled workflows stay disabled. Run restore-workflows once the CI credentials point at the target.');
      },
      'bridge-source-queues': tasks['bridge-source-queues'],
      'restore-workflows': () => restoreScheduledWorkflows(directory, wfEnv, undefined, log),
    };
    const journal = join(current, 'go-live.json');
    for (const phase of selected) {
      await work[phase]();
      const done = existsSync(journal) ? readJson<{phase: string; at: string; run: string}[]>(journal) : [];
      writeJson(journal, [...done, {phase, at: new Date().toISOString(), run: runId()}]);
      log(`go-live ${env}: ${phase} done.`);
    }
    return;
  }
  // Interim records of an early registrar move go before the environment they stand in for deploys.
  const result = await runCutover(directory, identity, removeInterimBeforeDeploy(tasks,
    selected => removeInterim(target, directory, [selected], log)), env);
  process.stdout.write(result === 'paused'
    ? 'Cutover paused at a checkpoint. Check cutover.jsonl for the registrar or Auth release gate, then resume with the same state.\n'
    : 'Verified cutover completed.\n');
}

/** The target account client, once built: a 401/403 from Cloudflare then logs the permission groups its token holds. */
let refusedBy: Cloudflare | undefined;

main().catch(async error => {
  const message = error instanceof Error ? error.message : 'Unknown operation failure';
  process.stderr.write('cf-move: ' + message + '\n');
  process.exitCode = 1;
  if (error instanceof ApiError && (error.status === 401 || error.status === 403) && refusedBy) {
    // Cloudflare's refusal text stays hidden (it can echo request data); the held group names show what is missing.
    const held = await tokenGroupNames(refusedBy).catch(() => undefined);
    process.stderr.write('cf-move: the target token holds: ' + (held ? held.join(', ') || 'no permission groups' : 'unreadable (cannot read its own policies)') + '\n');
  }
});
