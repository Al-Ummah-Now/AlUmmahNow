import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { releaseApps, skewArgsFor, type ReleaseApp } from '../release/promote.ts';

// First deploy of the release Workers into the target account (cf-move-deploy.yml), from the release build:
//   node --experimental-strip-types scripts/cf-move/first-deploy.ts [--env production|stage] [--only app,app] [--message <text>]
// The release's promote uploads a version next to the one serving and smokes it at 0%. In the target nothing
// serves yet: every Worker is a stub from `go-live --phase bootstrap-workers`, so each one is deployed outright, in
// release order. `wrangler deploy` also applies the Durable Object migrations and registers queue consumers, crons
// and the routes the config declares. Nothing is smoke-tested or rolled back here. Stage deploys the same build with
// each app's stage rule (its --env stage config and -stage Worker), as the stage release does.

/** The release apps to deploy, in release order, and the wrangler arguments of each (without the skew mapping). */
export function firstDeployPlan(root: string, env: string, only?: string[]) {
  if (env !== 'production' && env !== 'stage') throw new Error('--env must be production or stage');
  const known = releaseApps(root, env);
  const apps = known.filter(app => !only || only.includes(app.app));
  if (only && apps.length !== only.length) throw new Error('Unknown app in --only. Known: ' + known.map(app => app.app).join(', '));
  return apps.map(app => ({app, args: ['deploy', ...app.configArgs, ...(app.bundle ? ['--no-bundle', app.bundle] : [])]}));
}

async function main() {
  const {values} = parseArgs({options: {env: {type: 'string'}, only: {type: 'string'}, message: {type: 'string'}}});
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const log = (line: string) => void process.stdout.write(line + '\n');
  const message = values.message ?? `first deploy in the dedicated account (${process.env.GITHUB_SHA?.slice(0, 7) ?? 'local'})`;
  const plan = firstDeployPlan(root, values.env ?? 'production', values.only?.split(','));
  for (const {app, args} of plan) {
    // A first build has no older build to keep serving: the skew mapping holds only this one.
    const skew = await skewArgsFor(app as ReleaseApp, null, log);
    log(`\n== ${app.worker}`);
    execFileSync('npx', ['wrangler', ...args, ...skew, '--message', message], {cwd: app.cwd, stdio: 'inherit', env: {...process.env, CI: 'true'}});
  }
  log(`\nDeployed ${plan.length} Worker(s): ${plan.map(({app}) => app.worker).join(', ')}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
