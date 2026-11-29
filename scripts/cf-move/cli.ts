import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Cloudflare } from './cloudflare.ts';
import { inventory, environments, repositories, zones, type Environment, type Inventory } from './inventory.ts';
import { discover, dashboardSummary, checklist, type Dashboard } from './discovery.ts';
import { activateR2, provision, type IdMap } from './provision.ts';
import { activateSaas, prepareDns, type ZoneMap } from './dns.ts';
import { verifyStoreNames } from './secrets.ts';
import { assertRelayVerified, cleanupRelay, relayDryRun, relayPlan, runRelay, wranglerRunner } from './relay.ts';
import { dataCopy, required } from './copy.ts';
import { rewrite } from './rewrite.ts';
import { cutoverHooks, freeze, loadHooks, phases, registrarActive, restoreCrons, retire, runCutover } from './cutover.ts';
import { readJson, writeText, writeJson } from './files.ts';
import { rotatePlainSecrets, rotationCommand, rotationPlan } from './plain-secrets.ts';
import { flushCounters, reviewedAuthRelease, setFreeze, verifyFreeze } from './controls.ts';
import { internalKey, rebuildDerived, reportDlq, secretRotation } from './ops.ts';

const descriptions = {
  inventory: 'Enumerate tracked Wrangler bindings. In GitHub Actions, read the source dashboard and export a redacted manifest and checklist.',
  provision: 'Create or reuse D1, R2, KV, queues and DLQs, one Secrets Store and Turnstile widgets. Write the target ID map.',
  'config-rewrite': 'Rewrite the QA, stage and production configs using the three ID maps and zone IDs. Create four branches and draft PRs.',
  'secrets-relay': 'Copy every Secrets Store value byte for byte through temporary relay Workers and verify HMAC digests. Cutover generates the plain Worker secrets afresh.',
  'data-copy': 'Copy R2 with Super Slurper or rclone. In the final pass, verify object size and SHA-256, import D1 and copy expiring KV.',
  'dns-prepare': 'Create or reuse the six pending target zones. Copy eligible DNS records, page rules, rulesets and SaaS fallback origins.',
  'freeze/drain': 'Enable maintenance, stop source crons, drain work queues, record DLQs, pause queue delivery and flush durable counters.',
  cutover: 'Run one account-wide cutover with checkpoints, an owner registrar pause and staged deployment.',
  retire: 'After a verified cutover and 30 days, remove only inventory-matched workers, D1, KV, queues and non-evidence R2.',
} as const;
type Step = keyof typeof descriptions;
const allEnvironments = new Set<Step>(['config-rewrite', 'dns-prepare', 'cutover']);

function configPlan(step: Step, entries: Inventory[], options: {final?: boolean; rclone?: boolean}) {
  const r2 = options.rclone ? 'rclone copy --ignore-existing' : 'Super Slurper with overwrite=false';
  const actions = {
    inventory: ['Enumerate config bindings', 'GitHub Actions only: read source zones, DNS, rules, routing, SaaS, Access, Turnstile, worker secret names, queues, storage metrics and R2 settings'],
    provision: ['List or create D1, KV, queues, R2 and Secrets Store', 'Apply R2 CORS, lifecycle and locks and queue retention', 'Create or reuse Turnstile widgets', 'Save id-map.json'],
    'config-rewrite': ['Combine the three ID maps and the zone map', ...repositories.map(repo => `Create draft ops/dedicated-cloudflare-config PR in ${repo}`)],
    'secrets-relay': ['Relay and verify every Secrets Store entry through temporary source and target Workers'],
    'data-copy': [r2, 'Compare object sizes and downloaded byte SHA-256 hashes', ...(options.final ? ['Import non-search D1 snapshots and compare per-table counts', 'Copy designated KV including metadata and expiration'] : [])],
    'dns-prepare': zones.map(zone => `Prepare ${zone}: pending zone, reviewed DNS and rules, SaaS fallback`),
    'freeze/drain': ['Enable and verify maintenance', 'Clear source schedules', 'Drain work queues and record DLQ backlog', 'Pause deliveries', 'Flush durable counters'],
    cutover: phases.map(phase => phase === 'final-data-copy' ? phase + ' using ' + r2 : phase),
    retire: ['Validate matching completed cutover and 30-day wait', 'Delete only approved workers, D1, KV, queues and non-evidence R2'],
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

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      env: {type: 'string'}, 'dry-run': {type: 'boolean'}, confirm: {type: 'string'}, help: {type: 'boolean'},
      'repos-dir': {type: 'string'}, 'state-dir': {type: 'string'}, dashboard: {type: 'boolean'},
      final: {type: 'boolean'}, rclone: {type: 'boolean'}, cleanup: {type: 'boolean'},
    },
  });
  if (values.help) {
    process.stdout.write('pnpm cf-move <step> --env qa|stage|prod [--dry-run]\n' +
      Object.entries(descriptions).map(([step, description]) => `  ${step}   ${description}`).join('\n') + '\n');
    return;
  }
  const step = positionals[0] === 'freeze' ? 'freeze/drain' : positionals[0] as Step;
  const env = values.env as Environment;
  if (positionals.length !== 1 || !Object.hasOwn(descriptions, step) || !environments.includes(env)) {
    throw new Error('Usage: pnpm cf-move <step> --env qa|stage|prod [--dry-run]. See --help.');
  }
  const root = resolve(values['repos-dir'] ?? process.env.CF_MOVE_REPOS_DIR ?? '..');
  const directory = resolve(values['state-dir'] ?? process.env.CF_MOVE_STATE_DIR ?? '.cf-move');
  const envs = allEnvironments.has(step) ? environments : [env];

  // Validate credential presence before loading local inputs for execution.
  const liveInventory = step === 'inventory' && values.dashboard && !values['dry-run'];
  const apply = step !== 'inventory' && !values['dry-run'];
  if ((liveInventory || apply) && !inActions()) throw new Error('Live Cloudflare operations require the approved GitHub Actions workflow');
  const source = liveInventory || apply
    ? new Cloudflare(required('CF_MOVE_SOURCE_ACCOUNT_ID'), required('CF_MOVE_SOURCE_API_TOKEN'), fetch, undefined, Boolean(liveInventory))
    : undefined;
  const target = apply
    ? new Cloudflare(required('CF_MOVE_TARGET_ACCOUNT_ID'), required('CF_MOVE_TARGET_API_TOKEN'))
    : undefined;
  if (target && source?.id === target.id) throw new Error('Target account must differ from source account');
  if (values['dry-run'] && step === 'secrets-relay') {
    // Reads local files only. With the protected runner's private snapshot the plan lists every store entry.
    const snapshot = join(directory, env, 'dashboard.private.json');
    const mapPath = join(directory, env, 'id-map.json');
    const entry = existsSync(snapshot) ? readJson<Entry>(snapshot) : {inventory: inventory(root, env), dashboard: undefined};
    const plan = relayPlan([entry], existsSync(mapPath) ? readJson<IdMap>(mapPath) : undefined);
    process.stdout.write(JSON.stringify({...relayDryRun(plan, Boolean(entry.dashboard)), description: descriptions[step]}, null, 2) + '\n');
    return;
  }
  if (values['dry-run']) {
    const inventories = envs.map(selected => inventory(root, selected));
    process.stdout.write(JSON.stringify(configPlan(step, inventories, values), null, 2) + '\n');
    return;
  }
  const current = join(directory, env);
  if (step === 'inventory') {
    const i = inventory(root, env);
    const supplementary = liveInventory && process.env.CF_MOVE_SOURCE_READ_TOKEN
      ? new Cloudflare(source!.id, process.env.CF_MOVE_SOURCE_READ_TOKEN, fetch, undefined, true)
      : undefined;
    const dashboard = liveInventory ? await discover(source!, i, supplementary) : undefined;
    const summary = dashboard ? dashboardSummary(i, dashboard) : undefined;
    writeJson(join(current, 'inventory.json'), {...i, dashboard: summary});
    writeText(join(current, 'checklist.md'), checklist(i, summary));
    if (dashboard && process.env.CF_MOVE_PERSIST_RAW_INVENTORY === 'yes') {
      const bound = new Set(environments.flatMap(selected => inventory(root, selected).workers.flatMap(worker => worker.storeSecrets)));
      const storeScope = i.resources.filter(resource => resource.kind === 'store').map(resource => ({
        store: resource.name,
        unreferencedNames: (dashboard.results['store/' + resource.name] as {name?: string}[] | undefined)
          ?.flatMap(row => row.name && !bound.has(row.name) ? [row.name] : []) ?? null,
      }));
      writeJson(join(current, 'dashboard.private.json'), {inventory: i, dashboard, storeScope});
    }
    process.stdout.write(`Wrote ${env} inventory and checklist. Dashboard issues: ${dashboard?.issues.length ?? 'dashboard query not requested'}.\n`);
    return;
  }

  const confirm = `${step === 'retire' ? 'RETIRE' : 'APPLY'} ${step} ${env}`;
  if (values.confirm !== confirm) throw new Error('Confirmation required: ' + confirm);
  if (allEnvironments.has(step) && env !== 'prod') throw new Error(step + ' is account-wide. Select --env prod.');
  const loadEntry = (selected: Environment) => {
    const entry = readJson<Entry>(join(directory, selected, 'dashboard.private.json'));
    if (entry.inventory.env !== selected || entry.dashboard.sourceAccount !== source?.id || entry.dashboard.issues.length) {
      throw new Error('Source dashboard snapshot is incomplete or belongs to another account for ' + selected);
    }
    return entry;
  };
  const entries = envs.map(loadEntry);
  if (step === 'provision') {
    writeJson(join(current, 'id-map.json'), await provision(target!, entries[0].inventory, entries[0].dashboard));
    return;
  }
  if (step === 'dns-prepare') {
    const review = readJson<Parameters<typeof prepareDns>[2]>(join(directory, 'dns-review.json'));
    writeJson(join(directory, 'zone-map.json'), await prepareDns(target!, entries.map(entry => entry.dashboard), review));
    return;
  }
  const controls = {
    activate: () => setFreeze(source!, entries, true),
    verify: () => verifyFreeze(entries, true),
    flush: async () => {
      for (const {inventory} of entries) await flushCounters(source!, inventory, internalKey(inventory.env));
    },
  };
  if (step === 'freeze/drain') {
    const run = required('GITHUB_RUN_ID');
    await freeze(source!, entries, controls,
      (i, queue, count) => reportDlq(source!, i, queue, count, run, internalKey(i.env)));
    writeJson(join(current, 'frozen.json'), {sourceAccount: source!.id, env, at: new Date().toISOString()});
    return;
  }
  if (step === 'retire') {
    const all = environments.map(loadEntry);
    await retire(source!, target!, entries[0].inventory, entries[0].dashboard,
      readJson(join(directory, 'cutover.json')), accountIdentity(all, source!, target!), loadHooks(directory, ['retire-r2-objects']));
    return;
  }
  const maps = loadMaps(directory, entries, target!);
  if (step === 'secrets-relay') {
    const deployAccount = required('CF_MOVE_SOURCE_DEPLOY_ACCOUNT_ID');
    const deployToken = required('CF_MOVE_SOURCE_DEPLOY_API_TOKEN');
    if (deployAccount !== source!.id) throw new Error('CF_MOVE_SOURCE_DEPLOY_ACCOUNT_ID must be the source account. Run the relay before the CI credential switch.');
    const targetToken = required('CF_MOVE_TARGET_API_TOKEN');
    const relaySource = new Cloudflare(source!.id, deployToken, fetch, undefined, true);
    const wrangler = wranglerRunner({source: {account: source!.id, token: deployToken}, target: {account: target!.id, token: targetToken}});
    if (values.cleanup) {
      await cleanupRelay(directory, {source: relaySource, target: target!}, {wrangler, log: line => void process.stdout.write(line + '\n')});
      return;
    }
    // The relay Worker gets only a token minted for this run (Secrets Store writes on the target, 2 hours),
    // never the migration token. Minting failure fails the step.
    await runRelay({
      directory, plan: relayPlan([entries[0]], maps[0]), source: relaySource, target: target!,
      credentials: {digestKey: required('CF_MOVE_RELAY_DIGEST_KEY'), relayAuth: required('CF_MOVE_RELAY_AUTH')},
      run: required('GITHUB_RUN_ID') + '-' + (process.env.GITHUB_RUN_ATTEMPT ?? '1'),
      deps: {wrangler},
    });
    return;
  }
  if (step === 'data-copy') {
    if (values.final) {
      const state = readJson<{env: string; sourceAccount: string}>(join(current, 'frozen.json'));
      if (state.sourceAccount !== source!.id || state.env !== env) throw new Error('Final copy requires a matching source freeze');
    }
    await dataCopy(source!, target!, entries[0].inventory, maps[0], join(current, values.final ? 'final' : 'initial'),
      {final: Boolean(values.final), fallback: Boolean(values.rclone)});
    return;
  }
  const zoneMap = readJson<ZoneMap>(join(directory, 'zone-map.json'));
  if (step === 'config-rewrite') {
    const zoneIds = Object.fromEntries(Object.entries(zoneMap).map(([old, row]) => [old, row.id]));
    for (const url of rewrite(root, maps, zoneIds, true)) process.stdout.write(url + '\n');
    return;
  }
  const hook = loadHooks(directory, cutoverHooks.filter(name => name !== 'retire-r2-objects'));
  const identity = accountIdentity(entries, source!, target!);
  const result = await runCutover(directory, identity, {
    preflight: async () => {
      for (const item of entries) internalKey(item.inventory.env);
      secretRotation(required('CF_MOVE_GH_ORG_ADMIN_TOKEN'));
      await verifyFreeze(entries, false);
      for (const [index, item] of entries.entries()) await verifyStoreNames(target!, item.inventory, item.dashboard, maps[index]);
      // Names alone cannot prove the values. The relay report must show every store name byte-identical.
      assertRelayVerified(directory, relayPlan(entries, maps[0]), target!.id);
      hook('preflight');
    },
    freeze: () => freeze(source!, entries, controls,
      (i, queue, count) => reportDlq(source!, i, queue, count, identity, internalKey(i.env))),
    'final-data-copy': async () => {
      for (const [index, entry] of entries.entries()) {
        await dataCopy(source!, target!, entry.inventory, maps[index], join(directory, entry.inventory.env, 'final'),
          {final: true, fallback: Boolean(values.rclone)});
      }
    },
    'verify-copy': async () => {
      await controls.verify();
      for (const entry of entries) {
        const report = readJson<{final: boolean; sourceAccount: string; targetAccount: string; env: Environment; verify: unknown[]}>(
          join(directory, entry.inventory.env, 'final', 'verified-data.json'));
        const expected = entry.inventory.resources.filter(r => r.kind === 'r2' || (r.kind === 'd1' || r.kind === 'kv') && r.policy === 'copy').length;
        if (!report.final || report.sourceAccount !== source!.id || report.targetAccount !== target!.id || report.env !== entry.inventory.env ||
            report.verify.length !== expected) throw new Error('Final data verification is incomplete for ' + entry.inventory.env);
      }
    },
    registrar: () => registrarActive(target!, undefined, undefined, zoneMap),
    'switch-ci-secrets': async () => secretRotation(required('CF_MOVE_GH_ORG_ADMIN_TOKEN'))({
      account: target!.id, token: required('CF_MOVE_TARGET_API_TOKEN'),
    }),
    'rotate-plain-secrets': async () => {
      const plans = entries.map(({inventory}, index) => rotationPlan(root, inventory, maps[index]));
      const command = rotationCommand(root, target!, required('CF_MOVE_TARGET_API_TOKEN'), required('CF_MOVE_GH_TOKEN'));
      for (const plan of plans) await rotatePlainSecrets(target!, plan, command);
    },
    // Release smoke and E2E need to make writes. Source stays frozen after
    // registrar activation; only the verified target copy is unlocked.
    'enable-target-writes': () => setFreeze(target!, entries, false, maps),
    'auth-release': reviewedAuthRelease,
    'merge-configs': async () => hook('merge-configs'),
    'qa-deploy-e2e': async () => hook('qa-deploy-e2e'),
    'stage-deploy-e2e': async () => hook('stage-deploy-e2e'),
    'production-release': async () => hook('production-release'),
    'recreate-hostnames': async () => {
      await activateSaas(target!, entries[0].dashboard, zoneMap);
      await activateR2(target!, entries, maps, zoneMap);
      hook('reconcile-target-integrations');
    },
    'rebuild-search-and-kv': async () => {
      await verifyFreeze(entries, false);
      for (const [index, item] of entries.entries()) {
        await rebuildDerived(root, item.inventory, target!, maps[index], required('CF_MOVE_TARGET_API_TOKEN'), internalKey(item.inventory.env));
      }
    },
    'resume-target': async () => {
      await restoreCrons(target!, entries);
      await verifyFreeze(entries, false);
    },
    'verify-live': async () => hook('verify-live'),
  });
  process.stdout.write(result === 'paused'
    ? 'Cutover paused at a checkpoint. Check cutover.jsonl for the registrar or Auth release gate, then resume with the same state directory.\n'
    : 'Verified cutover completed.\n');
}

main().catch(error => {
  const message = error instanceof Error ? error.message : 'Unknown operation failure';
  process.stderr.write('cf-move: ' + message + '\n');
  process.exitCode = 1;
});
