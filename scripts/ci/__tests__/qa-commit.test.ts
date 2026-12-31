import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { askQa, endSummary, hasCommit, servedCommit, startSummary, waitForQa } from '../qa-commit.ts';

const QA = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);

describe('qa-commit', () => {
  it('takes only a full commit id from QA', () => {
    assert.equal(servedCommit({ version: 'x', commit: QA }), QA);
    for (const answer of [null, {}, { commit: 'dev' }, { commit: 'main' }, { commit: QA.slice(1) }, { commit: `${QA}\nref=evil` }]) assert.throws(() => servedCommit(answer));
  });

  it('goes on when QA serves the commit under test or a later one', () => {
    assert.deepEqual(['identical', 'ahead', 'behind', 'diverged', undefined].map(hasCommit), [true, true, false, false, false]);
  });

  it('waits while QA serves an earlier commit, and asks GitHub once per commit', async () => {
    const answers = [QA, QA, QA, NEWER];
    const asked: string[] = [];
    const served = await waitForQa(async () => answers.shift()!, async (commit) => { asked.push(commit); return commit === NEWER; }, 0);
    assert.equal(served, NEWER);
    assert.deepEqual(asked, [QA, NEWER]);
    await assert.rejects(waitForQa(async () => QA, async () => false, 5, 1), /never got there/);
  });

  it('names both commits when they differ', () => {
    assert.match(startSummary(QA, QA), /same commit/);
    assert.match(startSummary(NEWER, QA), new RegExp(`QA serves .${NEWER}[^]*from .${QA}., an earlier commit`));
    assert.match(startSummary(QA, NEWER, false), new RegExp(`from .${NEWER}., the branch`));
  });

  it('says so when QA changed in the middle, and nothing when it did not', () => {
    assert.equal(endSummary(QA, QA), null);
    assert.match(endSummary(QA, NEWER)!, new RegExp(`${QA}[^]*${NEWER}`));
  });

  it('asks again when QA does not answer at once, and gives up in the end', async () => {
    let calls = 0;
    const late = async () => (++calls < 3 ? new Response('', { status: 503 }) : Response.json({ commit: QA }));
    assert.equal(await askQa('https://qa.example', late as typeof fetch, 5, 0), QA);
    await assert.rejects(askQa('https://qa.example', (async () => new Response('', { status: 503 })) as typeof fetch, 2, 0), /503/);
  });

  it('every job that tests QA waits for it, and checks out no commit but its own', () => {
    const workflow = readFileSync(join(import.meta.dirname, '../../../.github/workflows/e2e-tests.yml'), 'utf8');
    const jobs = Object.fromEntries(workflow.slice(workflow.indexOf('\njobs:')).split(/\n {2}(?=[a-z][a-z0-9-]*:\n)/).slice(1).map((job) => [job.slice(0, job.indexOf(':')), job]));
    for (const name of ['e2e', 'dedicated', 'lighthouse']) {
      assert.match(jobs[name], /needs: qa-commit/, name);
      assert.doesNotMatch(jobs[name], /^\s+ref:/m, name);
    }
    assert.match(jobs['qa-commit-end'], /needs: \[qa-commit, e2e, dedicated, lighthouse\]/);
  });
});
