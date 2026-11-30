import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cutoverHooks, hooksPath, loadHooks } from './cutover.ts';
import { approvedHeads, configBranch, configRepos, releaseTag, runHook, type Deps } from './hooks.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha = (seed: string) => seed.repeat(40).slice(0, 40);
const heads = {AlUmmahNow: sha('a'), AlUmmahNowCMS: sha('b'), AlUmmahNowUI: sha('c')};
const headsEnv = Object.entries(heads).map(([repo, head]) => `${repo}=${head}`).join(',');

type PrState = {state: string; isDraft: boolean; head: string; mergeable: string; checks: string[]; merged?: string};

function fakeGitHub(prs: Record<string, PrState>, extra: (args: string[]) => string | undefined = () => undefined) {
  const calls: string[][] = [];
  const gh = (args: string[]) => {
    calls.push(args);
    const answer = extra(args);
    if (answer !== undefined) return answer;
    const repo = args[args.indexOf('--repo') + 1]?.split('/')[1] ?? '';
    if (args[0] === 'pr' && args[1] === 'list') {
      assert.equal(args[args.indexOf('--head') + 1], configBranch);
      const pr = prs[repo];
      return JSON.stringify(pr ? [{number: 10, state: pr.state, isDraft: pr.isDraft, headRefOid: pr.head, baseRefName: 'main',
        mergeable: pr.mergeable, mergeCommit: pr.merged ? {oid: pr.merged} : null,
        statusCheckRollup: pr.checks.map(conclusion => ({name: 'ci', status: 'COMPLETED', conclusion}))}] : []);
    }
    if (args[0] === 'pr' && args[1] === 'ready') return '';
    if (args[0] === 'pr' && args[1] === 'merge') {
      assert.equal(args[args.indexOf('--match-head-commit') + 1], heads[repo as keyof typeof heads]);
      prs[repo] = {...prs[repo], state: 'MERGED', merged: sha('e')};
      return '';
    }
    if (args[0] === 'run' && args[1] === 'list') return '[]';
    throw new Error('unexpected gh ' + args.join(' '));
  };
  return {gh, calls};
}

function deps(gh: Deps['gh'], env: Record<string, string> = {CF_MOVE_CONFIG_HEADS: headsEnv}): Deps & {lines: string[]} {
  const lines: string[] = [];
  return {gh, env, lines, log: line => void lines.push(line), delay: async () => {}, now: () => new Date('2026-11-30T03:00:00Z'),
    probe: async () => ({status: 200, cloudflare: true}), rclone: () => ''};
}

const openPrs = (): Record<string, PrState> => Object.fromEntries(configRepos.map(repo =>
  [repo, {state: 'OPEN', isDraft: true, head: heads[repo], mergeable: 'MERGEABLE', checks: ['SUCCESS', 'SKIPPED']}]));

test('the committed hooks.json defines every cutover hook and the cutover preflight accepts it', () => {
  const config = JSON.parse(readFileSync(hooksPath(repoRoot), 'utf8')) as Record<string, string[]>;
  assert.deepEqual(Object.keys(config).sort(), [...cutoverHooks].sort());
  for (const [name, command] of Object.entries(config)) {
    assert.deepEqual(command, ['node', '--experimental-strip-types', '--no-warnings', 'scripts/cf-move/hooks.ts', name]);
  }
  loadHooks(repoRoot, cutoverHooks);
});

test('a committed hook runs from the repo and fails closed without its inputs', () => {
  const hook = loadHooks(repoRoot, ['preflight'], {PATH: process.env.PATH, GH_TOKEN: 'inherited-not-passed'});
  assert.throws(() => hook('preflight', {}), /Deployment hook failed: preflight/);
});

test('approved heads must name all three config repos with full SHAs', () => {
  assert.deepEqual(approvedHeads(headsEnv), heads);
  assert.throws(() => approvedHeads(undefined), /CF_MOVE_CONFIG_HEADS/);
  assert.throws(() => approvedHeads(`AlUmmahNow=${sha('a')},AlUmmahNowCMS=abc,AlUmmahNowUI=${sha('c')}`), /CF_MOVE_CONFIG_HEADS/);
});

test('preflight passes on reviewed, mergeable, green config PRs and refuses anything else', async () => {
  await runHook('preflight', deps(fakeGitHub(openPrs()).gh));
  const failing = openPrs();
  failing.AlUmmahNowCMS.checks = ['SUCCESS', 'FAILURE'];
  await assert.rejects(runHook('preflight', deps(fakeGitHub(failing).gh)), /AlUmmahNowCMS config PR has failing or pending checks/);
  const moved = openPrs();
  moved.AlUmmahNowUI.head = sha('d');
  await assert.rejects(runHook('preflight', deps(fakeGitHub(moved).gh)), /AlUmmahNowUI config PR head changed since review/);
  const conflicted = openPrs();
  conflicted.AlUmmahNow.mergeable = 'CONFLICTING';
  await assert.rejects(runHook('preflight', deps(fakeGitHub(conflicted).gh)), /not mergeable \(CONFLICTING\)/);
  const missing = openPrs();
  delete missing.AlUmmahNowUI;
  await assert.rejects(runHook('preflight', deps(fakeGitHub(missing).gh)), /found 0/);
  const releasing = fakeGitHub(openPrs(), args => args.includes('in_progress') ? '[{"databaseId":1}]' : undefined);
  await assert.rejects(runHook('preflight', deps(releasing.gh)), /release is in progress/);
  await assert.rejects(runHook('preflight', deps(fakeGitHub(openPrs()).gh, {})), /CF_MOVE_CONFIG_HEADS/);
});

test('merge-configs merges each PR at its reviewed head once and skips merged ones on a rerun', async () => {
  const prs = openPrs();
  const first = fakeGitHub(prs);
  await runHook('merge-configs', deps(first.gh));
  assert.equal(first.calls.filter(args => args[1] === 'merge').length, 3);
  assert.equal(first.calls.filter(args => args[1] === 'ready').length, 3);
  for (const args of first.calls.filter(args => args[1] === 'merge')) {
    assert.ok(args.includes('--rebase') && args.includes('--admin') && !args.includes('--squash'));
  }
  const rerun = fakeGitHub(prs);
  await runHook('merge-configs', deps(rerun.gh));
  assert.equal(rerun.calls.filter(args => args[1] === 'merge').length, 0);
});

test('release tags use the US Eastern date, reuse a tag on the commit and count up from .2', () => {
  const now = new Date('2026-11-30T03:00:00Z'); // 22:00 on 29 November in New York.
  assert.deepEqual(releaseTag([], sha('e'), now), {name: 'v2026.11.29', create: true});
  assert.deepEqual(releaseTag([{name: 'v2026.11.29', sha: sha('f')}], sha('e'), now), {name: 'v2026.11.29.2', create: true});
  assert.deepEqual(releaseTag([{name: 'v2026.11.29', sha: sha('f')}, {name: 'v2026.11.29.2', sha: sha('e')}], sha('e'), now),
    {name: 'v2026.11.29.2', create: false});
});

test('live checks name every failing hostname', async () => {
  const d = deps(fakeGitHub(openPrs()).gh);
  d.probe = async host => host === 'media.alummahnow.net' ? {status: 200, cloudflare: false} : host === 'cms.alummahnow.net'
    ? Promise.reject(new Error('cert')) : {status: 200, cloudflare: true};
  await assert.rejects(runHook('reconcile-target-integrations', d), /cms\.alummahnow\.net \(TLS or connection failure\), media\.alummahnow\.net \(200, not Cloudflare\)/);
});

test('retire empties only a non-evidence bucket with keys, and checks it is empty', async () => {
  const base = {CF_MOVE_SOURCE_ACCOUNT_ID: 'a'.repeat(32), CF_MOVE_R2_KEY: 'k', CF_MOVE_R2_SECRET: 's', CF_MOVE_R2_JURISDICTION: 'default'};
  const calls: {args: string[]; endpoint?: string}[] = [];
  const d = deps(() => '', {...base, CF_MOVE_BUCKET: 'videos-qa'});
  d.rclone = (args, env) => {
    calls.push({args, endpoint: env.RCLONE_CONFIG_SRC_ENDPOINT});
    return '';
  };
  await runHook('retire-r2-objects', d);
  assert.deepEqual(calls.map(call => call.args[0]), ['delete', 'lsf']);
  assert.equal(calls[0].endpoint, `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`);
  await assert.rejects(runHook('retire-r2-objects', deps(() => '', {...base, CF_MOVE_BUCKET: 'al-ummah-now-csam-evidence-qa'})), /Evidence buckets/);
  await assert.rejects(runHook('retire-r2-objects', deps(() => '', {CF_MOVE_BUCKET: 'videos-qa'})), /R2 keys are required/);
  const leftover = deps(() => '', {...base, CF_MOVE_BUCKET: 'videos-qa'});
  leftover.rclone = args => args[0] === 'lsf' ? 'a.json\n' : '';
  await assert.rejects(runHook('retire-r2-objects', leftover), /still holds objects/);
});
