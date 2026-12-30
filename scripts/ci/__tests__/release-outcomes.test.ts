/**
 * The results of a release E2E run: no part of it writes over another's, a listing writes none, and
 * a part that delivers none is reported (red, not blocking) instead of read as "no problems".
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { partOf, readOutcomes } from '../release-outcomes.ts';
import { isListing, writeOutcomes } from '../../../apps/web/e2e/release/outcomes-file.ts';

const ROW = { id: 'a', repeat: 0, outcome: 'expected', errors: [] };
const dirWith = (files: Record<string, unknown>) => {
  const dir = mkdtempSync(join(tmpdir(), 'outcomes-'));
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data));
  return dir;
};
const BOTH = { 'release-outcomes.json': [ROW], 'release-outcomes-encode.json': [ROW] };
const gaps = (files: Record<string, unknown>, full = true) => readOutcomes(dirWith(files), { full }).gaps.map((g) => `${g.part}: ${g.why}`);

describe('writing outcomes', () => {
  it('a listing is known by its flag', () => {
    assert.equal(isListing(['node', 'playwright', 'test', '--list', '--pass-with-no-tests']), true);
    assert.equal(isListing(['node', 'playwright', 'test', '--reporter=list']), false);
  });

  it('in CI a second run of the same name goes next to the first', () => {
    const dir = dirWith({});
    assert.equal(writeOutcomes(dir, '', [ROW, ROW], true), 'release-outcomes.json');
    assert.equal(writeOutcomes(dir, '', [], true), 'release-outcomes-2.json');
    assert.equal(writeOutcomes(dir, '-encode', [ROW], true), 'release-outcomes-encode.json');
    assert.equal(JSON.parse(readFileSync(join(dir, 'release-outcomes.json'), 'utf8')).length, 2);
    assert.equal(readOutcomes(dir, { full: true }).rows.length, 3);
    assert.deepEqual(readOutcomes(dir, { full: true }).gaps, []);
  });

  it('by hand a new run replaces the last one', () => {
    const dir = dirWith({});
    writeOutcomes(dir, '', [ROW, ROW], false);
    writeOutcomes(dir, '', [ROW], false);
    assert.deepEqual(readdirSync(dir), ['release-outcomes.json']);
    assert.equal(readOutcomes(dir, { full: true }).rows.length, 1);
  });
});

describe('reading outcomes', () => {
  it('names the part of a file', () => {
    assert.deepEqual(
      ['release-outcomes.json', 'release-outcomes-2.json', 'release-outcomes-shared-state.json', 'release-outcomes-encode-3.json', 'other.json'].map(partOf),
      ['main', 'main', 'shared-state', 'encode', null],
    );
  });

  it('nothing is missing when both parts delivered', () => {
    assert.deepEqual(gaps(BOTH), []);
  });

  it('empty, missing and unreadable files are named', () => {
    assert.deepEqual(gaps({ ...BOTH, 'release-outcomes.json': [] }), ['main: an empty outcomes file']);
    assert.deepEqual(gaps({ 'release-outcomes.json': [ROW] }), ['encode: no outcomes file']);
    assert.deepEqual(gaps({ ...BOTH, 'release-outcomes.json': '[{' }), ['main: an outcomes file that cannot be read']);
    assert.deepEqual(gaps({}), ['main: no outcomes file', 'encode: no outcomes file']);
    assert.equal(readOutcomes('/no/such/dir', { full: true }).gaps.length, 2);
  });

  it('the shared-state part is expected only when it started', () => {
    assert.deepEqual(gaps({ ...BOTH, 'release-part-shared-state.txt': '' }), ['shared-state: no outcomes file']);
    assert.deepEqual(gaps({ ...BOTH, 'release-part-shared-state.txt': '', 'release-outcomes-shared-state.json': [] }), ['shared-state: an empty outcomes file']);
    assert.deepEqual(gaps({ ...BOTH, 'release-part-shared-state.txt': '', 'release-outcomes-shared-state.json': [ROW] }), []);
  });

  it('one spec by hand may leave a part without tests, not without a file', () => {
    assert.deepEqual(gaps({ ...BOTH, 'release-outcomes.json': [] }, false), []);
    assert.deepEqual(gaps({ 'release-outcomes.json': [ROW] }, false), ['encode: no outcomes file']);
  });
});

describe('the reports', () => {
  const run = (script: string, args: string[], files: Record<string, unknown>) => {
    const summary = join(dirWith({}), 'summary.md');
    writeFileSync(summary, '');
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', fileURLToPath(new URL(`../${script}`, import.meta.url)), ...args, '--dry-run', dirWith(files)],
      { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
    return { code: r.status, out: r.stdout, summary: readFileSync(summary, 'utf8') };
  };
  const vendorRow = { id: 'slow', repeat: 0, outcome: 'skipped', errors: [], vendorNotes: [{ provider: 'bunny', what: 'a clip', kind: 'encode-slow', waitedS: 900, videos: [] }] };

  for (const [script, args] of [['vendor-degraded-issue.ts', ['--env', 'stage', '--run-url', 'u', '--full']], ['nightly-flaky-issue.ts', ['--repeat', '1', '--run-url', 'u']]] as const) {
    it(`${script}: missing results are an error, a red job and a line in the summary`, () => {
      const r = run(script, [...args], { ...BOTH, 'release-outcomes.json': [] });
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /::error title=Release E2E results missing::.*main part: an empty outcomes file/);
      assert.match(r.summary, /main part: an empty outcomes file/);
    });

    it(`${script}: green when every part delivered`, () => {
      const r = run(script, [...args], BOTH);
      assert.equal(r.code, 0, r.out);
      assert.doesNotMatch(r.out, /::error/);
    });
  }

  it('a slow vendor alone is no error', () => {
    const r = run('vendor-degraded-issue.ts', ['--env', 'stage', '--run-url', 'u', '--full'], { ...BOTH, 'release-outcomes-encode.json': [vendorRow] });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /2 results, 1 vendor degraded/);
    assert.doesNotMatch(r.out, /Results are missing/);
  });

  it('the issue text says when results are missing', () => {
    const r = run('vendor-degraded-issue.ts', ['--env', 'stage', '--run-url', 'u', '--full'], { 'release-outcomes-encode.json': [vendorRow] });
    assert.equal(r.code, 1);
    assert.match(r.out, /Results are missing from this run \(main part: no outcomes file\), so there may be more\./);
  });
});

describe('release-e2e.yml', () => {
  const yml = readFileSync(new URL('../../../.github/workflows/release-e2e.yml', import.meta.url), 'utf8');
  const runs = yml.split(/^ {6}- /m).filter((step) => /npx playwright test /.test(step.replace(/^ *#.*$/gm, '')));

  it('every Playwright run of a job has its own output', () => {
    const suffixes = runs.map((step) => /^ +E2E_OUTPUT_SUFFIX: (\S+)$/m.exec(step)?.[1] ?? '');
    assert.ok(runs.length >= 5, `${runs.length} runs`);
    assert.equal(new Set(suffixes).size, runs.length, suffixes.join(', '));
  });

  it('every outcomes file is scanned and uploaded, and missing ones never block', () => {
    assert.match(yml, /"\$SUITE"\/release-outcomes\*\.json/);
    assert.match(yml, /env\.SUITE \}\}\/release-outcomes\*\.json/);
    assert.match(yml.slice(yml.indexOf('\n  vendor-report:')), /^ {4}continue-on-error: true$/m);
  });
});
