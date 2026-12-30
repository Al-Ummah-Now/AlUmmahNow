/**
 * The results a run of release-e2e.yml delivered: every release-outcomes*.json in a directory
 * (apps/web/e2e/release/outcome-reporter.ts), and the parts that delivered none. A part without
 * results says nothing about its tests, so a report must not read it as "no problems".
 *
 * Expected: the main and the encode part in every run, and each part that left a
 * release-part-<name>.txt when it started (the shared-state specs, which mostly have no tests to run).
 */
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Gap {
  part: string;
  why: string;
}

const ALWAYS = ['main', 'encode'];

/** release-outcomes.json → main, release-outcomes-encode.json → encode, release-outcomes-encode-2.json → encode */
export function partOf(file: string): string | null {
  const m = /^release-outcomes(?:-([a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*))?(?:-\d+)?\.json$/.exec(file);
  return m ? m[1] ?? 'main' : null;
}

/** `full`: the whole suite ran. Without it (one spec by hand) a part may have had no matching test. */
export function readOutcomes<Row>(dir: string, { full }: { full: boolean }): { rows: Row[]; gaps: Gap[] } {
  const names = existsSync(dir) ? readdirSync(dir).sort() : [];
  const started = names.map((n) => /^release-part-([a-z0-9-]+)\.txt$/.exec(n)?.[1]).filter((p): p is string => !!p);
  const byPart = new Map<string, { rows: Row[]; broken: boolean }>();
  for (const name of names) {
    const part = partOf(name);
    if (!part) continue;
    const got = byPart.get(part) ?? { rows: [], broken: false };
    byPart.set(part, got);
    try {
      const rows: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (Array.isArray(rows)) got.rows.push(...(rows as Row[]));
      else got.broken = true;
    } catch {
      got.broken = true;
    }
  }
  const gaps: Gap[] = [];
  for (const part of new Set([...ALWAYS, ...started, ...byPart.keys()])) {
    const got = byPart.get(part);
    if (!got) gaps.push({ part, why: 'no outcomes file' });
    else if (got.broken) gaps.push({ part, why: 'an outcomes file that cannot be read' });
    else if (!got.rows.length && (full || started.includes(part))) gaps.push({ part, why: 'an empty outcomes file' });
  }
  return { rows: [...byPart.values()].flatMap((p) => p.rows), gaps };
}

export const describeGaps = (gaps: readonly Gap[]) => gaps.map((g) => `${g.part} part: ${g.why}`).join('; ');

/** An error annotation and a line in the job summary. The caller ends its job red (exit 1). */
export function reportGaps(gaps: readonly Gap[]): void {
  if (!gaps.length) return;
  const text = `Results are missing, so this report is incomplete. ${describeGaps(gaps)}.`;
  process.stdout.write(`::error title=Release E2E results missing::${text}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Release E2E results missing\n\n${text}\n`);
}
