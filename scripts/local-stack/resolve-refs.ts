/**
 * The commit each sibling repo of the local stack last released, so the stack runs what production
 * runs (not whatever is on their main branch):
 *
 *   node --experimental-strip-types --no-warnings scripts/local-stack/resolve-refs.ts auth [cms www]
 *
 * - auth (AlUmmahNowAuth): every merge to main is released (release.yml on push to main); its
 *   last successful Release run is the released commit.
 * - cms (AlUmmahNowCMS), www (AlUmmahNowUI): a v* tag starts release.yml; the newest tag whose
 *   Release run succeeded.
 *
 * Prints `<name>_sha=<sha>` and `<name>_ref=<ref>` lines (append to $GITHUB_OUTPUT in CI).
 * Uses GITHUB_TOKEN / GH_TOKEN when set (public repos: also works without, at a lower rate limit).
 */
import { githubGet, real, type GetDeps } from './github-get.ts';

export const SIBLINGS = {
  auth: { repo: 'Al-Ummah-Now/AlUmmahNowAuth', workflow: 'release.yml', released: 'main' },
  cms: { repo: 'Al-Ummah-Now/AlUmmahNowCMS', workflow: 'release.yml', released: 'tag' },
  www: { repo: 'Al-Ummah-Now/AlUmmahNowUI', workflow: 'release.yml', released: 'tag' },
} as const;
export type Sibling = keyof typeof SIBLINGS;

export interface WorkflowRun {
  head_sha: string;
  head_branch: string | null;
  event: string;
  conclusion: string | null;
}

const TAG = /^v\d{4}\.\d{2}\.\d{2}(\.\d+)?$/;

/** The released run among successful Release runs, newest first. */
export function releasedRun(runs: WorkflowRun[], released: 'main' | 'tag'): WorkflowRun | undefined {
  return runs.find((run) =>
    run.conclusion === 'success' && run.event === 'push' && (released === 'main' ? run.head_branch === 'main' : TAG.test(run.head_branch ?? '')),
  );
}

async function releaseRuns(repo: string, workflow: string, released: 'main' | 'tag', deps?: Partial<GetDeps>): Promise<WorkflowRun[]> {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const query = released === 'main' ? 'branch=main&' : '';
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?${query}status=success&event=push&per_page=50`;
  return (await githubGet(url, { accept: 'application/vnd.github+json', token, read: (res) => res.json() as Promise<{ workflow_runs?: WorkflowRun[] }> }, deps)).workflow_runs ?? [];
}

/**
 * Every sibling has releases, so a list without one is never the answer: GitHub gave an empty or partial list with
 * status 200 (2026-12-29, two of ten jobs in the same minute). Asked again after these pauses, about two minutes in all.
 */
export const EMPTY_PAUSES_MS = [5_000, 10_000, 20_000, 30_000, 60_000];

/** GitHub's list of releases stayed empty. */
export class NoReleaseListError extends Error {}

/** Released commits of a sibling, newest first (successful Release runs); never empty. */
export async function releasedRefs(name: Sibling, deps?: Partial<GetDeps>): Promise<{ sha: string; ref: string }[]> {
  const { repo, workflow, released } = SIBLINGS[name];
  const { sleep, random, log } = { ...real, ...deps };
  for (let tries = 1; ; tries++) {
    const refs = refsOf(await releaseRuns(repo, workflow, released, deps), released);
    if (refs.length > 0) return refs;
    const pause = EMPTY_PAUSES_MS[tries - 1];
    if (pause === undefined) throw new NoReleaseListError(`${repo}: GitHub gave no list of its releases (asked ${tries} times: an empty or partial answer). This is GitHub's trouble, not a missing release: run the job again later`);
    log(`[local-stack] ${repo}: GitHub's list of its releases is empty; asking again in about ${pause / 1000} s`);
    // A tenth more at random: jobs that failed together do not come back together
    await sleep(Math.round(pause * (1 + random() / 10)));
  }
}

function refsOf(runs: WorkflowRun[], released: 'main' | 'tag'): { sha: string; ref: string }[] {
  const out: { sha: string; ref: string }[] = [];
  for (let rest = runs; ; ) {
    const run = releasedRun(rest, released);
    if (!run) break;
    if (!out.some((r) => r.sha === run.head_sha)) out.push({ sha: run.head_sha, ref: run.head_branch ?? run.head_sha });
    rest = rest.slice(rest.indexOf(run) + 1);
  }
  return out;
}

export async function resolveSibling(name: Sibling, deps?: Partial<GetDeps>): Promise<{ sha: string; ref: string }> {
  return (await releasedRefs(name, deps))[0]!;
}

if (import.meta.main) {
  const names = process.argv.slice(2) as Sibling[];
  for (const name of names.length ? names : (['auth'] as Sibling[])) {
    if (!(name in SIBLINGS)) throw new Error(`unknown sibling ${name} (${Object.keys(SIBLINGS).join(', ')})`);
    const { sha, ref } = await resolveSibling(name);
    process.stdout.write(`${name}_sha=${sha}\n${name}_ref=${ref}\n`);
  }
}
