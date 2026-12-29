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

/** A stall in one of these holds up main, a release, a production deploy or a merge. Nightly, manual and occasional ones are left out. */
const MUST_RETRY = [
  // main and pull requests (release-note-check is the required check)
  'deploy.yml', 'local-e2e.yml', 'player-e2e.yml', 'committed-secrets.yml', 'release-note-check.yml', 'codeql.yml', 'theme-visibility.yml',
  // a release and what it calls, the way back, and the live relay's deploy after it
  'release.yml', 'release-e2e.yml', 'secrets-check.yml', 'rollback.yml', 'rtmp-relay-deploy.yml',
] as const;

describe('jobs whose checkout is retried', () => {
  const workflows = readdirSync(DIR).filter((f) => f.endsWith('.yml')).map((f) => [f, readFileSync(new URL(f, DIR), 'utf8')] as const).filter(([, yml]) => yml.includes('GIT_HTTP_LOW_SPEED_TIME:'));

  it('are the ones that main, a release, a production deploy or a merge waits for', () => {
    for (const f of MUST_RETRY) assert.ok(workflows.some(([name]) => name === f), `${f} needs GIT_HTTP_LOW_SPEED_LIMIT and GIT_HTTP_LOW_SPEED_TIME`);
  });

  it('and every workflow that a release calls: env is not handed on to a called workflow', () => {
    const release = readFileSync(new URL('release.yml', DIR), 'utf8');
    const called = [...release.matchAll(/uses: \.\/\.github\/workflows\/([\w-]+\.yml)/g)].map((m) => m[1]!);
    assert.ok(called.length > 0);
    for (const f of called) assert.ok((MUST_RETRY as readonly string[]).includes(f), `release.yml calls ${f}: add it to MUST_RETRY`);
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
