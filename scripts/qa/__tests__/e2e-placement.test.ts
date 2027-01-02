/**
 * Guard: every E2E spec file has a placement (local stack or deployed QA/stage) with a reason,
 * in apps/web/e2e/test-utils/placement.ts (the table is generated from it, never committed:
 * scripts/e2e/placement-doc.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { SPEC_PLACEMENT } from '../../../apps/web/e2e/test-utils/placement.ts';
import { LOCAL_WEB_SPECS } from '../../../apps/web/e2e/test-utils/local-web-specs.ts';
import { renderPlacementDoc } from '../../e2e/placement-doc.ts';
import { neverRun, type SpecSources } from '../../e2e/never-run.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const SPEC = /\.spec\.ts$|\/release-prod\/[^/]+\.check\.ts$/;

function specFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name.startsWith('.')) return [];
    if (statSync(join(ROOT, path)).isDirectory()) return specFiles(path);
    return SPEC.test(path) ? [relative('.', path)] : [];
  });
}

const DEPLOYED_CATEGORY = /^(sso|bunny|media|pipeline|cross-app|shared-env): \S/;

describe('E2E placement', () => {
  const files = [...specFiles('apps/web/e2e'), ...specFiles('apps/admin-web/e2e')].sort();

  it('renders the placement table', () => {
    assert.match(renderPlacementDoc(), /^# Where each E2E spec runs/);
  });

  it('lists every spec file', () => {
    const missing = files.filter((f) => !(f in SPEC_PLACEMENT));
    assert.deepEqual(missing, [], 'add these to apps/web/e2e/test-utils/placement.ts (local or deployed, with a reason)');
  });

  it('lists no spec that does not exist', () => {
    const stale = Object.keys(SPEC_PLACEMENT).filter((f) => !files.includes(f));
    assert.deepEqual(stale, [], 'remove these from apps/web/e2e/test-utils/placement.ts');
  });

  it('gives every spec a reason, and every deployed spec its category', () => {
    for (const [file, { placement, reason }] of Object.entries(SPEC_PLACEMENT)) {
      assert.ok(reason.trim().length > 0, `${file}: no reason`);
      if (placement === 'deployed') assert.match(reason, DEPLOYED_CATEGORY, `${file}: a deployed reason starts with its category`);
    }
  });

  it('marks @load files', () => {
    for (const file of files) {
      const hasLoad = /@load\b/.test(readFileSync(join(ROOT, file), 'utf8'));
      assert.equal(Boolean(SPEC_PLACEMENT[file]?.load), hasLoad, `${file}: load flag must match its @load tests`);
    }
  });

  const text = (path: string) => readFileSync(join(ROOT, path), 'utf8');
  const textOf = (dir: string, name: RegExp) =>
    Object.fromEntries(readdirSync(join(ROOT, dir)).filter((f) => name.test(f)).map((f) => [`${dir}/${f}`, text(`${dir}/${f}`)]));
  const CONFIG = /^playwright[\w.-]*\.config\.ts$/;
  const real: SpecSources = {
    placement: SPEC_PLACEMENT,
    webList: LOCAL_WEB_SPECS,
    configs: { ...textOf('apps/web', CONFIG), ...textOf('apps/admin-web', CONFIG) },
    workflows: textOf('.github/workflows', /\.ya?ml$/),
    read: text,
  };

  it('every local spec is run by CI', () => {
    assert.deepEqual(neverRun(real), []);
  });

  describe('a spec that would never run is found', () => {
    const faults = (change: Partial<SpecSources>) => neverRun({ ...real, ...change }).join('\n');
    const without = (from: Record<string, string>, part: string) => Object.fromEntries(Object.entries(from).map(([path, t]) => [path, t.replaceAll(part, '')]));

    it('placed local, not in the web suite\'s list', () => {
      assert.match(faults({ webList: LOCAL_WEB_SPECS.filter((s) => s !== '01-homepage.spec.ts') }), /^apps\/web\/e2e\/01-homepage\.spec\.ts: placed local, but missing/);
    });
    it('in the list, not placed local', () => {
      assert.match(faults({ webList: [...LOCAL_WEB_SPECS, '07-performance.spec.ts'] }), /^apps\/web\/e2e\/07-performance\.spec\.ts: in LOCAL_WEB_SPECS, but not placed local/);
    });
    it('a new folder that neither the list nor a config covers', () => {
      assert.match(faults({ placement: { ...SPEC_PLACEMENT, 'apps/web/e2e/new/x.spec.ts': { placement: 'local' } } }), /^apps\/web\/e2e\/new\/x\.spec\.ts: placed local, but missing/);
    });
    it('a config no workflow runs, or only by hand', () => {
      assert.match(faults({ workflows: without(real.workflows, '-c playwright.player.config.ts') }), /e2e\/player\/controls\.spec\.ts: no workflow runs/);
      const byHand = Object.fromEntries(Object.entries(real.workflows).map(([path, t]) => [path, t.replace(/^ {2}(pull_request|push|schedule|workflow_call):/gm, '  by_hand:')]));
      assert.match(faults({ workflows: byHand }), /e2e\/player\/controls\.spec\.ts: no workflow runs/);
    });
    it('a file skipped without a variable that no workflow sets', () => {
      assert.match(faults({ workflows: without(real.workflows, 'SWEEP: ') }), /e2e\/themes\/sweep\.spec\.ts: skipped without SWEEP/);
    });
    it('a release or admin config with a list of its own', () => {
      assert.match(faults({ configs: without(real.configs, 'Object.keys(SPEC_PLACEMENT)') }), /playwright\.release\.config\.ts: no longer takes its specs from placement\.ts/);
    });
  });
});
