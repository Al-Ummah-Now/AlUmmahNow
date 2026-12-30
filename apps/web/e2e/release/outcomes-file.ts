/**
 * Where outcome-reporter.ts writes a run's results. Several Playwright runs of one CI job (the
 * specs, the shared-state specs) write next to each other, and scripts/ci/release-outcomes.ts reads
 * all of them: a file is never replaced there, and a listing writes none.
 */
import { writeFileSync } from 'fs';
import * as path from 'path';

/** `playwright test --list`: reporters run, no test does. */
export function isListing(argv: readonly string[] = process.argv): boolean {
  return argv.includes('--list');
}

/**
 * Writes release-outcomes<suffix>.json and returns its name. With `keep`, a file that is already
 * there stays, and these results go to release-outcomes<suffix>-2.json (-3, ...).
 */
export function writeOutcomes(dir: string, suffix: string, rows: readonly unknown[], keep: boolean): string {
  for (let n = 1; ; n++) {
    const name = `release-outcomes${suffix}${n > 1 ? `-${n}` : ''}.json`;
    try {
      writeFileSync(path.join(dir, name), JSON.stringify(rows, null, 1), { flag: keep ? 'wx' : 'w' });
      return name;
    } catch (e) {
      if (!keep || (e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}
