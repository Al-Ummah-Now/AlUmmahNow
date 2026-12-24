import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
// @ts-expect-error plain JavaScript, it runs before setup-node
import { newerOnQa } from '../qa-newer.mjs';

type Step = [name: string, conclusion: string | null];
/** GitHub's API with these main runs: run number → the steps of its deploy-qa job. */
const github = (runs: Record<number, Step[]>, event = 'push') => async (path: string) =>
  path.includes('/workflows/')
    ? { workflow_runs: Object.keys(runs).map((n) => ({ id: Number(n) * 10, run_number: Number(n), event, head_sha: `sha${n}` })) }
    : { jobs: [{ name: 'test', steps: [{ name: 'Deploy nothing', conclusion: 'success' }] }, { name: 'deploy-qa', steps: runs[Number(/runs\/(\d+)/.exec(path)![1]) / 10].map(([name, conclusion]) => ({ name, conclusion })) }] };
const DEPLOYED: Step[] = [['Setup pnpm', 'success'], ['Deploy API to QA', 'success']];
const SKIPPED: Step[] = [['Setup pnpm', 'skipped'], ['Deploy API to QA', 'skipped']];

test('a run deploys although main moved on, while no newer run has deployed', async () => {
  assert.equal(await newerOnQa(github({ 7: DEPLOYED, 8: [], 9: [], 10: SKIPPED }), 8, 'deploy-qa'), null);
});

test('an older run never replaces a newer one', async () => {
  assert.equal((await newerOnQa(github({ 8: [], 9: DEPLOYED }), 8, 'deploy-qa')).run_number, 9);
  // It failed half way: some of its code and its migrations are there
  assert.equal((await newerOnQa(github({ 9: [['Deploy WebSocket Server to QA', 'success'], ['Deploy API to QA', 'failure'], ['Deploy Web to QA', 'skipped']] }), 8, 'deploy-qa')).run_number, 9);
  assert.equal(await newerOnQa(github({ 9: DEPLOYED }), 8, 'deploy-qa-media'), null, 'each job looks at its own deploys');
});

test('a failed question to GitHub stops the job instead of guessing', async () => {
  await assert.rejects(newerOnQa(async () => { throw new Error('502'); }, 8, 'deploy-qa'));
});

test('both QA jobs ask, may read the runs, and have a deploy step it can see', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  for (const job of ['deploy-qa', 'deploy-qa-media']) {
    const body = new RegExp(`\\n  ${job}:\\n([\\s\\S]*?)(?=\\n  [a-z-]+:\\n)`).exec(workflow)![1];
    assert.match(body, new RegExp(`qa-newer\\.mjs ${job}\\n`));
    assert.match(body, /\n {6}actions: read\n/);
    assert.match(body, /\n {6}- name: Deploy /);
    assert.match(body, new RegExp(`group: ${job}\\n\\s+cancel-in-progress: false`));
  }
});
