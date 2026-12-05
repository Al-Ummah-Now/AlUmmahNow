import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { releaseApps, skewArgsFor } from '../release/promote.ts';

// First deploy of the release Workers into the target account (cf-move-deploy.yml), from the release build:
//   node --experimental-strip-types scripts/cf-move/first-deploy.ts [--only app,app] [--message <text>]
// The release's promote uploads a version next to the one serving and smokes it at 0%. In the target nothing
// serves yet: every Worker is a stub from `go-live --phase bootstrap-workers`, so each one is deployed outright, in
// release order. `wrangler deploy` also applies the Durable Object migrations and registers queue consumers, crons
// and the routes the config declares. Nothing is smoke-tested or rolled back here.

const {values} = parseArgs({options: {only: {type: 'string'}, message: {type: 'string'}}});
const root = fileURLToPath(new URL('../..', import.meta.url));
const log = (line: string) => void process.stdout.write(line + '\n');
const message = values.message ?? `first deploy in the dedicated account (${process.env.GITHUB_SHA?.slice(0, 7) ?? 'local'})`;
const only = values.only?.split(',');
const apps = releaseApps(root, 'production').filter(app => !only || only.includes(app.app));
if (only && apps.length !== only.length) throw new Error('Unknown app in --only. Known: ' + releaseApps(root, 'production').map(app => app.app).join(', '));
for (const app of apps) {
  // A first build has no older build to keep serving: the skew mapping holds only this one.
  const skew = await skewArgsFor(app, null, log);
  log(`\n== ${app.worker}`);
  execFileSync('npx', ['wrangler', 'deploy', ...app.configArgs, ...(app.bundle ? ['--no-bundle', app.bundle] : []), ...skew, '--message', message],
    {cwd: app.cwd, stdio: 'inherit', env: {...process.env, CI: 'true'}});
}
log(`\nDeployed ${apps.length} Worker(s): ${apps.map(app => app.worker).join(', ')}.`);
