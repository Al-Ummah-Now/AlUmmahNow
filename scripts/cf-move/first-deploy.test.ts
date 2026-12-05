import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { firstDeployPlan } from './first-deploy.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('the stage first deploy uses every app\'s stage config and Worker, production its own', () => {
  const stage = firstDeployPlan(root, 'stage');
  const production = firstDeployPlan(root, 'production');
  assert.deepEqual(stage.map(({app}) => app.app), production.map(({app}) => app.app));
  for (const {app, args} of stage) {
    assert.ok(app.worker.endsWith('-stage'), app.worker);
    assert.deepEqual(args.slice(args.indexOf('--env'), args.indexOf('--env') + 2), ['--env', 'stage'], app.app);
  }
  for (const {app, args} of production) {
    assert.ok(!app.worker.endsWith('-stage'), app.worker);
    assert.ok(!args.includes('stage'), app.app);
  }
  assert.deepEqual(firstDeployPlan(root, 'stage', ['web']).map(({app}) => app.worker), ['al-ummah-now-stage']);
  assert.throws(() => firstDeployPlan(root, 'qa'), /production or stage/);
  assert.throws(() => firstDeployPlan(root, 'stage', ['nope']), /Unknown app/);
});

test('the first-deploy workflow runs only for the environment its confirmation names, and stage never deploys production', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/cf-move-deploy.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(workflow, /'DEPLOY prod'/);
  // Every deploying job (auth, app-build, cms, ui; app needs app-build) checks the confirmation against the environment.
  assert.equal(workflow.match(/inputs\.confirm ==/g)?.length, 4);
  assert.equal(workflow.match(/inputs\.confirm == format\('DEPLOY \{0\}', inputs\.env\)/g)?.length, 4);
  assert.match(workflow, /WENV: \$\{\{ inputs\.env == 'prod' && 'production' \|\| inputs\.env \}\}/);
  // QA deploys Auth only: every other deploying job refuses it.
  assert.equal(workflow.match(/inputs\.env != 'qa' && inputs\.confirm/g)?.length, 3);
  // Outside Auth's bundle step (one build for every environment, as in the release) and the production migration,
  // every command takes the environment from WENV.
  const literal = workflow.split('\n').filter(line => !line.trim().startsWith('#') && /--env production/.test(line));
  assert.deepEqual(literal.map(line => line.trim()), [
    '(cd apps/auth && npx wrangler deploy --dry-run -c wrangler.json --env production --outdir ../../dist/auth)',
    'else node --experimental-strip-types --no-warnings scripts/release/d1-migrate.ts --env production; fi',
  ]);
});
