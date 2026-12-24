#!/usr/bin/env node
/**
 * Writes current=true unless a newer main run already put its code on QA (deploy.yml, `node qa-newer.mjs <job>`).
 *
 * Runs can reach the deploy job out of order, and an older build must not replace a newer one. It is not enough to be
 * behind main's head: on 2026-12-24 merges came faster than the 30 minutes a run takes, and 11 green runs in a row
 * deployed nothing. The deploy job's concurrency group runs one at a time, so no newer deploy is half way here.
 */
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The job got as far as deploying something, also when it failed after that. */
export const deployed = (job) => (job.steps ?? []).some((s) => s.name.startsWith('Deploy ') && ['success', 'failure', 'cancelled'].includes(s.conclusion));

/** @param get reads a path of the repository in GitHub's API */
export async function newerOnQa(get, runNumber, jobName) {
  const { workflow_runs: runs } = await get('actions/workflows/deploy.yml/runs?branch=main&per_page=100');
  const newer = runs.filter((r) => r.run_number > runNumber && ['push', 'workflow_dispatch'].includes(r.event));
  for (const run of newer) {
    const { jobs } = await get(`actions/runs/${run.id}/jobs?filter=all&per_page=100`);
    if (jobs.some((j) => j.name === jobName && deployed(j))) return run;
  }
  return null;
}

async function main() {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_NUMBER, GITHUB_TOKEN, GITHUB_OUTPUT, GITHUB_SHA } = process.env;
  const get = async (path) => {
    const res = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, { headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${path}`);
    return res.json();
  };
  const run = await newerOnQa(get, Number(GITHUB_RUN_NUMBER), process.argv[2]);
  appendFileSync(GITHUB_OUTPUT, `current=${!run}\n`);
  if (run) process.stdout.write(`::notice::QA deployment skipped for ${GITHUB_SHA.slice(0, 7)}. QA already has the newer ${run.head_sha.slice(0, 7)} (run ${run.id}).\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
