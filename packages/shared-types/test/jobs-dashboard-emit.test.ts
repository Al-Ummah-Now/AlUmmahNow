/** How producers reach the jobs dashboard: pokes are few, and nothing here can stop the work it reports on. */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { emitJob, JOBS_POKE_WINDOW_MS, pokeJobs, resetJobPokes, withJobPokes, type JobsQueueMessage } from '../src/jobs-dashboard/emit.ts';
import { JOB_HEAD_EVENT, publishAdminLive } from '../src/admin-live.ts';

function queue(fail = false) {
  const sent: Array<{ message: JobsQueueMessage; delay?: number }> = [];
  return {
    sent,
    env: {
      JOBS_QUEUE: {
        send: async (message: JobsQueueMessage, options?: { delaySeconds?: number }) => {
          if (fail) throw new Error('queue down');
          sent.push({ message, delay: options?.delaySeconds });
        },
      },
    },
  };
}
beforeEach(() => resetJobPokes());

test('a burst of changes is one poke per database, until the window passes', async () => {
  const q = queue();
  for (let i = 0; i < 20; i++) await pokeJobs(q.env, 'search', undefined, 1_000 + i);
  await pokeJobs(q.env, 'reports', undefined, 1_000);
  assert.deepEqual(q.sent.map((s) => s.message), [{ v: 1, type: 'poke', db: 'search' }, { v: 1, type: 'poke', db: 'reports' }]);
  assert.ok(q.sent[0]!.delay! * 1000 > JOBS_POKE_WINDOW_MS, 'the read comes after every change the poke stands for');
  await pokeJobs(q.env, 'search', undefined, 1_000 + JOBS_POKE_WINDOW_MS);
  assert.equal(q.sent.length, 3);
});

test('a queue that is down or not bound changes nothing for the work, and the next change asks again', async () => {
  const down = queue(true);
  assert.equal(await pokeJobs(down.env, 'search'), false);
  assert.equal(await withJobPokes(down.env, ['search'], undefined, async () => 'done'), 'done');
  await new Promise((r) => setImmediate(r));
  assert.equal(await pokeJobs({}, 'search'), false);
  assert.equal(await emitJob({}, undefined, { updatedAt: 1 } as never), false);
  const up = queue();
  assert.equal(await pokeJobs(up.env, 'search'), true);
  assert.equal(up.sent.length, 1);
});

test('work that fails still says so, and keeps its own error', async () => {
  const q = queue();
  await assert.rejects(withJobPokes(q.env, ['search'], undefined, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(q.sent.length, 1);
});

test('a live update about a job asks for a read; the dashboard’s own event never does', async () => {
  const q = queue();
  await publishAdminLive(q.env, 'jobs', { kind: JOB_HEAD_EVENT, id: 'captions:1' });
  await publishAdminLive(q.env, 'errors', { kind: 'group', id: 'e1' });
  assert.equal(q.sent.length, 0);
  await publishAdminLive(q.env, 'jobs', { kind: 'job', id: 'j1' });
  assert.deepEqual(q.sent.map((s) => s.message), [{ v: 1, type: 'poke', db: 'search' }]);
});
