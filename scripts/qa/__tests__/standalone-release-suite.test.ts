/**
 * Guard: standalone Playwright release suites (local-e2e.yml webkit, release-e2e.yml,
 * prod-signed-in.yml, upload-formats-qa.yml) copy apps/web/e2e/release into a temp folder
 * outside the monorepo. Every relative runtime import outside e2e/release/ (and transitively
 * from those helpers) must be explicitly copied by every workflow, and specs that run in a
 * standalone suite must import only Node builtins and @playwright/test.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { SPEC_PLACEMENT } from '../../../apps/web/e2e/test-utils/placement.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const WEB = join(ROOT, 'apps/web');

const WORKFLOWS = [
  '.github/workflows/local-e2e.yml',
  '.github/workflows/release-e2e.yml',
  '.github/workflows/prod-signed-in.yml',
  '.github/workflows/upload-formats-qa.yml',
] as const;

const ENTRY_FILES = [
  'playwright.release.config.ts',
  'playwright.formats-qa.config.ts',
];

// Kept in step with ALL_BROWSERS in apps/web/playwright.release.config.ts
const ALL_BROWSERS =
  /(anonymous-console|arabic-hydration|realtime-toasts|admin-content|embed-frame-sound|autofill-forms|studio-[\w-]+)\.spec\.ts$/;

const IMPORT_RE =
  /^\s*(?:import|export)\s+(?!type\b)(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;

const NODE_BUILTINS = new Set([
  'assert',
  'buffer',
  'child_process',
  'crypto',
  'dns',
  'events',
  'fs',
  'fs/promises',
  'http',
  'https',
  'net',
  'os',
  'path',
  'stream',
  'timers',
  'timers/promises',
  'url',
  'util',
  'zlib',
]);

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function tsFilesIn(dir: string): string[] {
  const full = join(WEB, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full).flatMap((name) => {
    const rel = join(dir, name);
    if (name === 'node_modules' || name.startsWith('.')) return [];
    if (statSync(join(WEB, rel)).isDirectory()) return tsFilesIn(rel);
    return rel.endsWith('.ts') ? [rel] : [];
  });
}

function resolveTsTarget(fromFile: string, specifier: string): string {
  const raw = normalize(join(dirname(fromFile), specifier));
  const candidates = [raw, `${raw}.ts`, `${raw}.tsx`, join(raw, 'index.ts')];
  for (const candidate of candidates) {
    if (existsSync(join(WEB, candidate)) && statSync(join(WEB, candidate)).isFile()) {
      return candidate;
    }
  }
  throw new Error(`Unresolved relative import "${specifier}" from apps/web/${fromFile}`);
}

function runtimeImports(relFile: string): string[] {
  const source = stripComments(readFileSync(join(WEB, relFile), 'utf8'));
  const specs: string[] = [];
  for (const match of source.matchAll(IMPORT_RE)) {
    const spec = match[1];
    if (spec) specs.push(spec);
  }
  return specs;
}

function isStandaloneSpec(relFile: string): boolean {
  if (!relFile.endsWith('.spec.ts')) return true;
  if (ALL_BROWSERS.test(relFile)) return true;
  const placement = SPEC_PLACEMENT[`apps/web/${relFile}`]?.placement;
  return placement === 'deployed';
}

describe('standalone release E2E suite', () => {
  const allSeeds = [...ENTRY_FILES, ...tsFilesIn('e2e/release'), ...tsFilesIn('e2e/manual')];
  const standaloneSeeds = allSeeds.filter(isStandaloneSpec);

  const visitedAll = new Set<string>();
  const externalFiles = new Set<string>();
  const queueAll = [...allSeeds];
  while (queueAll.length > 0) {
    const current = queueAll.pop()!;
    if (visitedAll.has(current)) continue;
    visitedAll.add(current);

    for (const spec of runtimeImports(current)) {
      if (!spec.startsWith('.')) continue;
      const target = resolveTsTarget(current, spec);
      const insideCopiedTree =
        target.startsWith('e2e/release/') ||
        target.startsWith('e2e/manual/') ||
        target.startsWith('e2e/test-fixtures/') ||
        ENTRY_FILES.includes(target);
      if (!insideCopiedTree) {
        externalFiles.add(target);
      }
      queueAll.push(target);
    }
  }

  const visitedStandalone = new Set<string>();
  const unexpectedPackages: string[] = [];
  const queueStandalone = [...standaloneSeeds];
  while (queueStandalone.length > 0) {
    const current = queueStandalone.pop()!;
    if (visitedStandalone.has(current)) continue;
    visitedStandalone.add(current);

    for (const spec of runtimeImports(current)) {
      if (spec.startsWith('.')) {
        queueStandalone.push(resolveTsTarget(current, spec));
      } else if (
        spec !== '@playwright/test' &&
        !spec.startsWith('@playwright/test/') &&
        !spec.startsWith('node:') &&
        !NODE_BUILTINS.has(spec)
      ) {
        unexpectedPackages.push(`${relative(ROOT, join(WEB, current))} -> ${spec}`);
      }
    }
  }

  it('uses only Node builtins and @playwright/test in standalone-run specs and helpers', () => {
    assert.deepEqual(unexpectedPackages, []);
  });

  for (const workflow of WORKFLOWS) {
    it(`${workflow} copies every helper imported by the standalone release suite`, () => {
      const content = readFileSync(join(ROOT, workflow), 'utf8');
      const missing = [...externalFiles].sort().filter((file) => !content.includes(file));
      assert.deepEqual(
        missing,
        [],
        `${workflow} must copy these files into $SUITE so standalone Playwright runs can resolve them`,
      );
    });
  }
});
