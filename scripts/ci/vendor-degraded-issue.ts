/**
 * Flags the owner when Bunny (a vendor) degraded a release E2E run (release-e2e.yml, job
 * vendor-report). Owner rule 2026-12-14: "dont block on vendor issues": a test skipped for Bunny's
 * fault does not stop the release (apps/web/e2e/release/vendor-rules.ts), but it never goes quiet.
 *
 * Reads the run's release-outcomes*.json (release-outcomes.ts) and keeps ONE issue per target,
 * "Bunny <env> encode degraded" (label vendor-degraded):
 * - some test vendor-degraded: the open issue gets this run's numbers as its body and a comment;
 *   none open, one is created;
 * - none, in a full run (--full: the whole suite's encode part ran): an open issue gets a comment
 *   and is closed. A partial run (one spec by hand) never closes it, nor does one whose results
 *   are not all there: that is an error and exit 1 (the job is red, the release goes on).
 *
 * Only test titles, our video ids and Bunny's numbers (status, %, seconds): the repository is
 * public, so no tokens, e-mail addresses or user data (the outcome files were scanned before upload).
 *
 * Usage: node --experimental-strip-types scripts/ci/vendor-degraded-issue.ts
 *          --env stage --run-url <url> [--full] [--dry-run] <directory of the outcome files>
 * Env: GITHUB_TOKEN, GITHUB_REPOSITORY (owner/name).
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describeGaps, readOutcomes, reportGaps, type Gap } from './release-outcomes.ts';

export interface VendorNoteRow {
  provider: string;
  what: string;
  kind: string;
  waitedS: number;
  videos: Array<{ id: string; status?: string; progress?: number }>;
  detail?: string;
}

export interface OutcomeRow {
  id: string;
  outcome: string;
  vendorNotes?: VendorNoteRow[];
}

export interface Degraded {
  test: string;
  note: VendorNoteRow;
}

export const LABEL = 'vendor-degraded';
export const title = (env: string) => `Bunny ${env} encode degraded`;

/** Every vendor-degraded note of a skipped test, one per test and note. */
export function collect(rows: readonly OutcomeRow[]): Degraded[] {
  const out: Degraded[] = [];
  for (const r of rows) {
    if (r.outcome !== 'skipped') continue;
    for (const note of r.vendorNotes ?? []) if (note && typeof note.what === 'string') out.push({ test: r.id, note });
  }
  return out;
}

const cell = (s: string) => s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const KIND: Record<string, string> = {
  'encode-slow': 'encode not started/finished in time',
  'upload-lost': 'upload lost after our retry',
  'provider-slow': 'slow or failing on both attempts',
};

export function issueBody(env: string, list: readonly Degraded[], runUrl: string, date: string, gaps: readonly Gap[] = []): string {
  const longest = Math.max(0, ...list.map((d) => d.note.waitedS));
  return [
    `Bunny's ${env} library degraded the release E2E run of ${date} ([run](${runUrl})): ${list.length} test(s) were skipped as **vendor degraded**, longest wait ${longest} s.`,
    '',
    ...(gaps.length ? [`Results are missing from this run (${describeGaps(gaps)}), so there may be more.`, ''] : []),
    'These did **not** block the release (owner rule 2026-12-14: "dont block on vendor issues"; `apps/web/e2e/release/vendor-rules.ts`). Bunny\'s own status page may still say operational. A test is only counted here when Bunny itself (asked live through `upload-status`) still had the video uploading or processing, or kept losing a just-created upload; our own errors fail the run instead.',
    '',
    '| Test | What | Bunny | Waited | Videos (our id, Bunny status, %) | Evidence |',
    '|---|---|---|---|---|---|',
    ...list.map(({ test, note }) => `| ${cell(test)} | ${cell(note.what)} | ${cell(KIND[note.kind] ?? note.kind)} | ${note.waitedS} s | ${cell(note.videos.map((v) => `${v.id}${v.status ? ` ${v.status}` : ''}${typeof v.progress === 'number' ? ` ${v.progress}%` : ''}`).join(', ') || '-')} | ${cell(note.detail ?? '')} |`),
    '',
    'What to do: nothing is broken on our side. If it repeats across releases, raise it with Bunny support (library, times and video ids above), and check the media gate passed on the next run. This body is rewritten by every run that sees it (`scripts/ci/vendor-degraded-issue.ts`); a full run without it closes the issue.',
  ].join('\n');
}

async function gh(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'aun-release-e2e',
    },
  });
  if (!res.ok) throw new Error(`GitHub ${init.method ?? 'GET'} ${path}: ${res.status} ${await res.text()}`);
  return res;
}

async function main(argv: string[]): Promise<number> {
  let env = '';
  let runUrl = '';
  let full = false;
  let dryRun = false;
  let dir = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--env') env = argv[++i];
    else if (argv[i] === '--run-url') runUrl = argv[++i];
    else if (argv[i] === '--full') full = true;
    else if (argv[i] === '--dry-run') dryRun = true;
    else dir = argv[i];
  }
  if (!/^(qa|stage)$/.test(env)) throw new Error(`--env must be qa or stage, got '${env}'`);
  if (!dir) throw new Error('the directory of the outcome files is missing');
  const { rows, gaps } = readOutcomes<OutcomeRow>(dir, { full });
  reportGaps(gaps);
  const list = collect(rows);
  const date = new Date().toISOString().slice(0, 10);
  process.stdout.write(`${rows.length} results, ${list.length} vendor degraded\n`);
  if (dryRun) {
    if (list.length) process.stdout.write(`${issueBody(env, list, runUrl, date, gaps)}\n`);
  } else {
    await updateIssue(env, list, runUrl, date, gaps, full).catch(warn);
  }
  return gaps.length ? 1 : 0;
}

/** Flagging must never turn the job red: a GitHub API failure is a warning. */
function warn(e: unknown): void {
  process.stdout.write(`::warning::vendor-degraded issue not updated: ${e instanceof Error ? e.message : String(e)}\n`);
}

async function updateIssue(env: string, list: readonly Degraded[], runUrl: string, date: string, gaps: readonly Gap[], full: boolean): Promise<void> {
  // By label, then by title (an issue created while the label could not be set has none)
  type Listed = Array<{ number: number; title: string; pull_request?: unknown }>;
  const find = (list: Listed) => list.find((i) => !i.pull_request && i.title === title(env));
  const issue = find((await (await gh(`/issues?state=open&labels=${LABEL}&per_page=20`)).json()) as Listed)
    ?? find((await (await gh('/issues?state=open&per_page=100&sort=created&direction=desc')).json()) as Listed);
  if (!list.length) {
    if (issue && full && !gaps.length) {
      await gh(`/issues/${issue.number}/comments`, { method: 'POST', body: JSON.stringify({ body: `${date}: a full ${env} run had no vendor-degraded test ([run](${runUrl})). Closing.` }) });
      await gh(`/issues/${issue.number}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed', state_reason: 'completed' }) });
      process.stdout.write(`Closed #${issue.number}\n`);
    }
    return;
  }
  const body = issueBody(env, list, runUrl, date, gaps);
  const summary = `${date}: ${list.length} vendor-degraded test(s), longest wait ${Math.max(0, ...list.map((d) => d.note.waitedS))} s ([run](${runUrl})): ${list.map((d) => `${d.note.what} (${d.note.kind})`).join('; ')}`.slice(0, 60000);
  if (issue) {
    await gh(`/issues/${issue.number}`, { method: 'PATCH', body: JSON.stringify({ body }) });
    await gh(`/issues/${issue.number}/comments`, { method: 'POST', body: JSON.stringify({ body: summary }) });
    process.stdout.write(`Updated #${issue.number}\n`);
  } else {
    const create = (labels: string[]) => gh('/issues', { method: 'POST', body: JSON.stringify({ title: title(env), body, labels }) });
    const created = (await (await create([LABEL]).catch(() => create([]))).json()) as { number: number };
    process.stdout.write(`Created #${created.number}\n`);
  }
  process.stdout.write(`::warning title=Bunny ${env} degraded (not blocking)::${list.length} test(s) skipped for Bunny; see the "${title(env)}" issue\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e: unknown) => {
    warn(e);
    process.exit(0);
  });
}
