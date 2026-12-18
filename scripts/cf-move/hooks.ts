// Cutover deployment hooks. scripts/cf-move/hooks.json runs this file once per hook:
//   node --experimental-strip-types --no-warnings scripts/cf-move/hooks.ts <hook>
// The runner gives each hook a minimal environment plus GH_TOKEN and, for retire, the bucket and
// its S3 keys. Every hook is idempotent: rerunning after a failure skips what is already done. GitHub is polled at most
// every five minutes, one call per repo per check. Nothing here prints a secret.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const org = 'Al-Ummah-Now';
export const configBranch = 'ops/dedicated-cloudflare-config';
/** The three config repos in merge and release order. Auth is merged and released by the runner itself. */
export const configRepos = ['AlUmmahNow', 'AlUmmahNowCMS', 'AlUmmahNowUI'] as const;
type Repo = typeof configRepos[number];
/** The workflow each repo runs on a push to main, which deploys QA. */
const qaDeploy: Record<Repo, string> = {AlUmmahNow: 'deploy.yml', AlUmmahNowCMS: 'deploy-qa.yml', AlUmmahNowUI: 'deploy-qa.yml'};
/** Release workflow jobs (by name prefix) that make up the stage half of a tag release. */
const stageJobs: Record<Repo, string[]> = {
  AlUmmahNow: ['Stage (', 'Stage E2E', 'Secrets (stage)'],
  AlUmmahNowCMS: ['Stage ('],
  AlUmmahNowUI: ['Stage (', 'Sites stage'],
};
/** Public hostnames that must answer over valid TLS from Cloudflare once the target serves them. */
export const liveHosts = [
  'alummahnow.net', 'www.alummahnow.net', 'videos.alummahnow.net', 'videos.api.alummahnow.net', 'auth.alummahnow.net',
  'account.alummahnow.net', 'admin.alummahnow.net', 'admin.api.alummahnow.net', 'cms.alummahnow.net', 'live.alummahnow.net',
  'realtime.alummahnow.net', 'status.alummahnow.net', 'media.alummahnow.net', 'alummahnow.org', 'alummahnow.dev', 'alummahnow.link',
];

export type Gh = (args: string[]) => string;
export type Deps = {
  gh: Gh;
  env: Record<string, string | undefined>;
  /** scripts/cf-move/id-maps/config-prs.json in this checkout. */
  pinsPath: string;
  log: (line: string) => void;
  delay: (ms: number) => Promise<void>;
  probe: (host: string) => Promise<{status: number; cloudflare: boolean}>;
  rclone: (args: string[], env: Record<string, string>) => string;
  now: () => Date;
};
const pollMs = 5 * 60_000;
const waitLimit = 36; // 3 hours of five-minute checks.
const green = (conclusion?: string | null) => ['SUCCESS', 'SKIPPED', 'NEUTRAL', 'success', 'skipped', 'neutral'].includes(conclusion ?? '');

/** The held config PRs, pinned by number and the head config-rewrite pushed. Committed and reviewed; never read from state. */
export const configPrsPath = (repo: string) => join(repo, 'scripts', 'cf-move', 'id-maps', 'config-prs.json');
export type Pin = {pr: number; head: string};
export function pinnedPrs(path: string): Record<Repo, Pin> {
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, Partial<Pin>> : {};
  const pins = {} as Record<Repo, Pin>;
  for (const repo of configRepos) {
    const pin = raw[repo];
    if (!pin || !Number.isInteger(pin.pr) || (pin.pr ?? 0) < 1 || !/^[a-f0-9]{40}$/.test(pin.head ?? '')) {
      throw new Error(`scripts/cf-move/id-maps/config-prs.json must pin the ${repo} config PR number and head`);
    }
    pins[repo] = {pr: pin.pr!, head: pin.head!};
  }
  return pins;
}

type Pr = {number: number; state: string; isDraft: boolean; headRefName: string; headRefOid: string; baseRefName: string; mergeable: string;
  isCrossRepository: boolean; headRepositoryOwner?: {login?: string} | null;
  mergeCommit?: {oid?: string} | null; statusCheckRollup?: {name?: string; context?: string; status?: string; conclusion?: string | null; state?: string}[]};

/** Looks the held PR up by its pinned number and rejects anything that is not that branch, in this org, at that head. */
function configPr(deps: Deps, repo: Repo, pin: Pin): Pr {
  const pr = JSON.parse(deps.gh(['pr', 'view', String(pin.pr), '--repo', `${org}/${repo}`, '--json',
    'number,state,isDraft,headRefName,headRefOid,baseRefName,isCrossRepository,headRepositoryOwner,mergeable,mergeCommit,statusCheckRollup'])) as Pr;
  if (pr.number !== pin.pr) throw new Error(`GitHub returned a different PR for ${repo}#${pin.pr}`);
  if (pr.state === 'CLOSED') throw new Error(`The ${repo} config PR #${pin.pr} is closed`);
  if (pr.headRefName !== configBranch || pr.baseRefName !== 'main') throw new Error(`The ${repo} config PR #${pin.pr} is not ${configBranch} into main`);
  if (pr.isCrossRepository !== false || pr.headRepositoryOwner?.login !== org) throw new Error(`The ${repo} config PR #${pin.pr} does not come from ${org}/${repo}`);
  if (pr.headRefOid !== pin.head) throw new Error(`The ${repo} config PR #${pin.pr} head is not the one config-rewrite pushed`);
  return pr;
}

function checksGreen(pr: Pr) {
  const checks = pr.statusCheckRollup ?? [];
  return checks.length > 0 && checks.every(check => green(check.conclusion ?? check.state));
}

function assertMergeable(repo: Repo, pr: Pr) {
  if (pr.mergeable !== 'MERGEABLE') throw new Error(`The ${repo} config PR is not mergeable (${pr.mergeable})`);
  if (!checksGreen(pr)) throw new Error(`The ${repo} config PR has failing or pending checks`);
}

function mergedCommit(deps: Deps, repo: Repo, pins: Record<Repo, Pin>) {
  const pr = configPr(deps, repo, pins[repo]);
  const oid = pr.mergeCommit?.oid;
  if (pr.state !== 'MERGED' || !oid || !/^[a-f0-9]{40}$/.test(oid)) throw new Error(`The ${repo} config PR is not merged`);
  return oid;
}

type Run = {databaseId: number; status: string; conclusion: string; headSha: string};

/** Waits for the newest run of a workflow for a commit. Returns its id once it succeeded; throws when it failed. */
async function waitForRun(deps: Deps, repo: string, workflow: string, sha: string, extra: string[] = []) {
  for (let check = 0; check < waitLimit; check++) {
    const runs = JSON.parse(deps.gh(['run', 'list', '--repo', `${org}/${repo}`, '--workflow', workflow, '--commit', sha, ...extra,
      '--limit', '1', '--json', 'databaseId,status,conclusion,headSha'])) as Run[];
    const run = runs.find(row => row.headSha === sha);
    if (run?.status === 'completed') {
      if (run.conclusion !== 'success') throw new Error(`${repo} ${workflow} run ${run.databaseId} ended ${run.conclusion}`);
      deps.log(`${repo} ${workflow}: run ${run.databaseId} succeeded for ${sha.slice(0, 12)}.`);
      return run.databaseId;
    }
    await deps.delay(pollMs);
  }
  throw new Error(`${repo} ${workflow} did not finish for ${sha.slice(0, 12)} within three hours`);
}

/** Next release tag for the commit: reuse a tag already on it, else vYYYY.MM.DD (US Eastern date), then .2, .3, ... */
export function releaseTag(existing: {name: string; sha: string}[], sha: string, now: Date) {
  const day = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'})
    .format(now).replaceAll('-', '.');
  const base = 'v' + day;
  const same = existing.find(tag => tag.sha === sha && (tag.name === base || tag.name.startsWith(base + '.')));
  if (same) return {name: same.name, create: false};
  const names = new Set(existing.map(tag => tag.name));
  if (!names.has(base)) return {name: base, create: true};
  for (let n = 2; ; n++) if (!names.has(`${base}.${n}`)) return {name: `${base}.${n}`, create: true};
}

function tagsFor(deps: Deps, repo: Repo, now: Date) {
  const day = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'})
    .format(now).replaceAll('-', '.');
  const refs = JSON.parse(deps.gh(['api', `repos/${org}/${repo}/git/matching-refs/tags/v${day}`])) as {ref: string; object: {sha: string}}[];
  return refs.map(ref => ({name: ref.ref.replace('refs/tags/', ''), sha: ref.object.sha}));
}

type Job = {name: string; status: string; conclusion: string | null};
async function waitForJobs(deps: Deps, repo: Repo, run: number, prefixes: string[] | 'all') {
  for (let check = 0; check < waitLimit; check++) {
    const view = JSON.parse(deps.gh(['run', 'view', String(run), '--repo', `${org}/${repo}`, '--json', 'status,conclusion,jobs'])) as
      {status: string; conclusion: string; jobs: Job[]};
    const jobs = prefixes === 'all' ? view.jobs : view.jobs.filter(job => prefixes.some(prefix => job.name.startsWith(prefix)));
    const failed = jobs.find(job => job.status === 'completed' && !green(job.conclusion));
    if (failed) throw new Error(`${repo} release run ${run}: ${failed.name} ended ${failed.conclusion}`);
    if (prefixes === 'all' ? view.status === 'completed' : jobs.length > 0 && jobs.every(job => job.status === 'completed')) {
      if (prefixes === 'all' && view.conclusion !== 'success') throw new Error(`${repo} release run ${run} ended ${view.conclusion}`);
      return;
    }
    await deps.delay(pollMs);
  }
  throw new Error(`${repo} release run ${run} did not finish within three hours`);
}

/** The release run started by the tag on the merged config commit (it may still be running). */
async function releaseRun(deps: Deps, repo: Repo, sha: string) {
  for (let check = 0; check < waitLimit; check++) {
    const runs = JSON.parse(deps.gh(['run', 'list', '--repo', `${org}/${repo}`, '--workflow', 'release.yml', '--event', 'push',
      '--commit', sha, '--limit', '1', '--json', 'databaseId,status,conclusion,headSha'])) as Run[];
    if (runs[0]?.headSha === sha) return runs[0].databaseId;
    await deps.delay(pollMs);
  }
  throw new Error(`No ${repo} release run started for ${sha.slice(0, 12)}`);
}

export const hooks = {
  /** The three pinned config PRs are at the heads config-rewrite pushed, are mergeable with green checks, and no release is running. */
  async preflight(deps: Deps) {
    const pins = pinnedPrs(deps.pinsPath);
    for (const repo of configRepos) {
      const pr = configPr(deps, repo, pins[repo]);
      if (pr.state !== 'MERGED') assertMergeable(repo, pr);
      const running = JSON.parse(deps.gh(['run', 'list', '--repo', `${org}/${repo}`, '--workflow', 'release.yml', '--status', 'in_progress',
        '--limit', '5', '--json', 'databaseId'])) as unknown[];
      if (running.length) throw new Error(`A ${repo} release is in progress; let it finish before the cutover`);
      deps.log(`${repo}: config PR #${pr.number} ${pr.state === 'MERGED' ? 'merged' : 'ready'} at ${pins[repo].head.slice(0, 12)}.`);
    }
  },

  /** Merges each config PR at its reviewed head (skips one already merged there). The merge deploys QA. */
  async 'merge-configs'(deps: Deps) {
    const pins = pinnedPrs(deps.pinsPath);
    for (const repo of configRepos) {
      const pr = configPr(deps, repo, pins[repo]);
      if (pr.state !== 'MERGED') {
        assertMergeable(repo, pr);
        if (pr.isDraft) deps.gh(['pr', 'ready', String(pr.number), '--repo', `${org}/${repo}`]);
        deps.gh(['pr', 'merge', String(pr.number), '--repo', `${org}/${repo}`, '--rebase', '--admin', '--match-head-commit', pins[repo].head]);
      }
      deps.log(`${repo}: config PR #${pr.number} merged as ${mergedCommit(deps, repo, pins).slice(0, 12)}.`);
    }
  },

  /** Waits for each repo's QA deploy of the merged config, then runs the release regressions against QA. */
  async 'qa-deploy-e2e'(deps: Deps) {
    const pins = pinnedPrs(deps.pinsPath);
    const merged = Object.fromEntries(configRepos.map(repo => [repo, mergedCommit(deps, repo, pins)])) as Record<Repo, string>;
    for (const repo of configRepos) await waitForRun(deps, repo, qaDeploy[repo], merged[repo], ['--event', 'push']);
    const sha = merged.AlUmmahNow;
    const existing = JSON.parse(deps.gh(['run', 'list', '--repo', `${org}/AlUmmahNow`, '--workflow', 'release-e2e.yml',
      '--commit', sha, '--event', 'workflow_dispatch', '--limit', '1', '--json', 'databaseId,status,conclusion,headSha'])) as Run[];
    if (!existing.some(run => run.headSha === sha && run.conclusion === 'success')) {
      if (!existing.some(run => run.headSha === sha && run.status !== 'completed')) {
        deps.gh(['workflow', 'run', 'release-e2e.yml', '--repo', `${org}/AlUmmahNow`, '--ref', 'main', '-f', 'env=qa']);
      }
      await waitForRun(deps, 'AlUmmahNow', 'release-e2e.yml', sha, ['--event', 'workflow_dispatch']);
    }
  },

  /** Tags each merged config commit with the normal release tag and waits for the stage half of each release. */
  async 'stage-deploy-e2e'(deps: Deps) {
    const pins = pinnedPrs(deps.pinsPath);
    for (const repo of configRepos) {
      const sha = mergedCommit(deps, repo, pins);
      const tag = releaseTag(tagsFor(deps, repo, deps.now()), sha, deps.now());
      if (tag.create) deps.gh(['api', '--method', 'POST', `repos/${org}/${repo}/git/refs`, '-f', `ref=refs/tags/${tag.name}`, '-f', `sha=${sha}`]);
      deps.log(`${repo}: release tag ${tag.name} on ${sha.slice(0, 12)}.`);
      await waitForJobs(deps, repo, await releaseRun(deps, repo, sha), stageJobs[repo]);
      deps.log(`${repo}: stage deployed and checked.`);
    }
  },

  /** Waits for each tag release to finish production (its own smoke, promotion and rollback gates). */
  async 'production-release'(deps: Deps) {
    const pins = pinnedPrs(deps.pinsPath);
    for (const repo of configRepos) {
      const sha = mergedCommit(deps, repo, pins);
      await waitForJobs(deps, repo, await releaseRun(deps, repo, sha), 'all');
      deps.log(`${repo}: production release succeeded for ${sha.slice(0, 12)}.`);
    }
  },

  /** Every public hostname answers over valid TLS from Cloudflare (the runner has already verified SaaS and R2 domains). */
  async 'reconcile-target-integrations'(deps: Deps) {
    await probeAll(deps);
  },

  /** Live checks after resume: hostnames answer, and the post-release E2E run for the production commit passed. */
  async 'verify-live'(deps: Deps) {
    await probeAll(deps);
    const sha = mergedCommit(deps, 'AlUmmahNow', pinnedPrs(deps.pinsPath));
    await waitForRun(deps, 'AlUmmahNow', 'e2e-tests.yml', sha);
  },

  /** Empties one approved non-evidence source bucket, then checks it is empty. The runner deletes the bucket. */
  async 'retire-r2-objects'(deps: Deps) {
    const {CF_MOVE_BUCKET: bucket, CF_MOVE_R2_JURISDICTION: jurisdiction, CF_MOVE_SOURCE_ACCOUNT_ID: account,
      CF_MOVE_R2_KEY: key, CF_MOVE_R2_SECRET: secret} = deps.env;
    if (!bucket || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(bucket)) throw new Error('CF_MOVE_BUCKET is missing or invalid');
    if (/evidence|csam/i.test(bucket)) throw new Error('Evidence buckets are never emptied');
    if (!account || !/^[a-f0-9]{32}$/.test(account) || !key || !secret) throw new Error('Source account and R2 keys are required to retire a bucket');
    const host = `${account}.${jurisdiction && jurisdiction !== 'default' ? jurisdiction + '.' : ''}r2.cloudflarestorage.com`;
    const env = {RCLONE_CONFIG_SRC_TYPE: 's3', RCLONE_CONFIG_SRC_PROVIDER: 'Cloudflare', RCLONE_CONFIG_SRC_ACCESS_KEY_ID: key,
      RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY: secret, RCLONE_CONFIG_SRC_ENDPOINT: 'https://' + host, RCLONE_CONFIG_SRC_REGION: 'auto'};
    deps.rclone(['delete', '--', 'src:' + bucket], env);
    if (deps.rclone(['lsf', '--max-depth', '1', '--', 'src:' + bucket], env).trim()) throw new Error(`Bucket ${bucket} still holds objects`);
    deps.log(`Emptied ${bucket}.`);
  },
} satisfies Record<string, (deps: Deps) => Promise<void>>;

async function probeAll(deps: Deps) {
  const failures: string[] = [];
  for (const host of liveHosts) {
    try {
      const result = await deps.probe(host);
      if (result.status >= 500 || !result.cloudflare) failures.push(`${host} (${result.status}${result.cloudflare ? '' : ', not Cloudflare'})`);
    } catch {
      failures.push(`${host} (TLS or connection failure)`);
    }
  }
  if (failures.length) throw new Error('Live hostnames failing: ' + failures.join(', '));
  deps.log(`All ${liveHosts.length} public hostnames answer over TLS from Cloudflare.`);
}

const defaultDeps = (): Deps => ({
  gh: args => {
    if (!process.env.GH_TOKEN) throw new Error('GH_TOKEN is required for deployment hooks');
    try {
      return execFileSync('gh', args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
    } catch {
      throw new Error('GitHub operation failed: ' + args.slice(0, 2).join(' '));
    }
  },
  env: process.env,
  pinsPath: configPrsPath(process.cwd()),
  log: line => void process.stdout.write(line + '\n'),
  delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
  probe: async host => {
    const response = await fetch('https://' + host + '/', {redirect: 'manual', signal: AbortSignal.timeout(30_000)});
    await response.body?.cancel();
    return {status: response.status, cloudflare: Boolean(response.headers.get('cf-ray'))};
  },
  rclone: (args, env) => {
    try {
      return execFileSync('rclone', args, {encoding: 'utf8', env: {PATH: process.env.PATH, HOME: process.env.HOME, ...env},
        stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024});
    } catch {
      throw new Error(`rclone ${args[0]} failed`);
    }
  },
  now: () => new Date(),
});

export async function runHook(name: string, deps: Deps = defaultDeps()) {
  if (!Object.hasOwn(hooks, name)) throw new Error('Unknown deployment hook: ' + name);
  await hooks[name as keyof typeof hooks](deps);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  runHook(process.argv[2] ?? '').catch(error => {
    process.stderr.write('cf-move hook: ' + (error instanceof Error ? error.message : 'failed') + '\n');
    process.exitCode = 1;
  });
}
