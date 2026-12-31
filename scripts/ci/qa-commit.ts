/**
 * The QA run (e2e-tests.yml) starts after a release with the newest main, while QA often still serves an earlier
 * commit: a new spec then failed on an older page. So the run waits for QA first.
 *
 *   qa-commit.ts start           waits until QA serves the commit under test or a later one; outputs `served`
 *   qa-commit.ts end <served>    asks again after the run, and says so when QA changed in the middle
 *
 * Both write to the run's summary. By hand on another branch nothing is waited for: QA never serves it.
 *
 * Env: WEB_APP_URL, GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA.
 */
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const FULL_SHA = /^[0-9a-f]{40}$/;

/** The commit in QA's answer. */
export function servedCommit(answer: unknown): string {
  const commit = (answer as { commit?: unknown } | null)?.commit;
  if (typeof commit !== 'string' || !FULL_SHA.test(commit)) throw new Error('QA did not name the commit it serves');
  return commit;
}

/** `compare/<under test>...<served>`: QA serves that commit, or one that has it. */
export function hasCommit(status: unknown): boolean {
  return status === 'identical' || status === 'ahead';
}

export function startSummary(served: string, tested: string, onMain = true): string {
  const line = served === tested ? 'The specs are from the same commit.'
    : onMain ? `The specs are from \`${tested}\`, an earlier commit: QA has moved on.`
    : `The specs are from \`${tested}\`, the branch this run was started on.`;
  return ['### What this run tests', '', `QA serves \`${served}\`.`, line, ''].join('\n');
}

/** Asks QA every `everyMs` until `has` says that what it serves is far enough, for `limitMs` at most. */
export async function waitForQa(ask: () => Promise<string>, has: (served: string) => Promise<boolean>, everyMs = 60_000, limitMs = 90 * 60_000): Promise<string> {
  const until = Date.now() + limitMs;
  let last = '';
  for (;;) {
    const served = await ask();
    // GitHub is asked only about a commit not seen before
    if (served !== last && await has(served)) return served;
    last = served;
    if (Date.now() + everyMs > until) throw new Error(`QA still serves ${served}: the commit under test never got there`);
    await new Promise((done) => setTimeout(done, everyMs));
  }
}

export function endSummary(before: string, after: string): string | null {
  if (before === after) return null;
  return ['### QA changed during this run', '',
    `It served \`${before}\` when the run began and \`${after}\` when it ended. A failure may come from the change: run it again before looking for a fault.`, ''].join('\n');
}

export async function askQa(url: string, fetcher: typeof fetch = fetch, tries = 5, waitMs = 10_000): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetcher(new URL('/api/build-version', url), { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`QA answered ${response.status}`);
      return servedCommit(await response.json());
    } catch (error) {
      if (attempt >= tries) throw error;
      await new Promise((done) => setTimeout(done, waitMs));
    }
  }
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main([mode, before]: string[]): Promise<void> {
  const summary = (text: string) => appendFileSync(env('GITHUB_STEP_SUMMARY'), `${text}\n`);
  const ask = () => askQa(env('WEB_APP_URL'));
  if (mode === 'end') {
    const served = await ask();
    const text = endSummary(servedCommit({ commit: before }), served);
    console.log(text ?? `QA still serves ${served}`);
    if (text) {
      summary(text);
      console.log(`::warning title=QA changed during this run::from ${before!.slice(0, 10)} to ${served.slice(0, 10)}`);
    }
    return;
  }
  if (mode !== 'start') throw new Error('Usage: qa-commit.ts start | end <commit>');
  const tested = env('GITHUB_SHA');
  const onMain = env('GITHUB_REF') === 'refs/heads/main';
  const has = async (served: string) => {
    const response = await fetch(`https://api.github.com/repos/${env('GITHUB_REPOSITORY')}/compare/${tested}...${served}`, {
      headers: { Authorization: `Bearer ${env('GITHUB_TOKEN')}`, Accept: 'application/vnd.github+json' },
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} about ${served}`);
    const there = hasCommit(((await response.json()) as { status?: unknown }).status);
    if (!there) console.log(`QA serves ${served}, without ${tested}: waiting`);
    return there;
  };
  const served = onMain ? await waitForQa(ask, has) : await ask();
  appendFileSync(env('GITHUB_OUTPUT'), `served=${served}\n`);
  summary(startSummary(served, tested, onMain));
  console.log(`QA serves ${served}; specs from ${tested}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`::error title=Which commit does QA serve::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
