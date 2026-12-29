/**
 * A stalled checkout is retried only while its job still has time. actions/checkout tries 3 times; one try lasts up to
 * 5 minutes when the connection stalls before it is set up (curl's connect limit; GIT_HTTP_LOW_SPEED_TIME counts only
 * after that), with pauses of 10 to 20 seconds. A 5-minute job ended on its first try (2026-12-29) and stopped main.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const DIR = new URL('../../../.github/workflows/', import.meta.url);
const LEAST_MINUTES = 20;

describe('jobs whose checkout is retried', () => {
  const workflows = readdirSync(DIR).filter((f) => f.endsWith('.yml')).map((f) => [f, readFileSync(new URL(f, DIR), 'utf8')] as const).filter(([, yml]) => yml.includes('GIT_HTTP_LOW_SPEED_TIME:'));

  it('are the ones main and the releases wait for', () => {
    for (const f of ['deploy.yml', 'local-e2e.yml', 'release.yml']) assert.ok(workflows.some(([name]) => name === f), f);
  });

  for (const [file, yml] of workflows) {
    it(`${file}: each has time for every try`, () => {
      const jobs = yml.slice(yml.indexOf('\njobs:\n') + 7).split(/^(?=  [\w-]+:\s*$)/m).filter((job) => job.includes('actions/checkout@'));
      assert.ok(jobs.length > 0);
      for (const job of jobs) {
        const limit = /^    timeout-minutes: (.+)$/m.exec(job)?.[1] ?? '';
        // No number: an expression, or no limit of its own (6 hours)
        if (/^\d+$/.test(limit)) assert.ok(Number(limit) >= LEAST_MINUTES, `${job.split(':')[0].trim()}: ${limit} minutes, needs ${LEAST_MINUTES}`);
      }
    });
  }
});
