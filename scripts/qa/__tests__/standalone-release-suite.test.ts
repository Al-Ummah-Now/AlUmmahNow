/**
 * Guard: standalone Playwright release suites (local-e2e.yml webkit, release-e2e.yml,
 * prod-signed-in.yml, upload-formats-qa.yml) copy apps/web/e2e/release into a temp folder
 * outside the monorepo. Every relative runtime import (static import/export, dynamic import(),
 * or require()) reached from a workflow's copied entrypoints must be copied to the matching
 * path inside $SUITE by an actual `cp` command in that workflow, and standalone-run specs must
 * import only Node builtins and @playwright/test.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { SPEC_PLACEMENT } from '../../../apps/web/e2e/test-utils/placement.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const WEB = join(ROOT, 'apps/web');

interface WorkflowSuiteSpec {
  workflow: string;
  suiteMarker: string;
  stripPrefix: string;
  entries: string[];
}

const WORKFLOW_SUITES: readonly WorkflowSuiteSpec[] = [
  {
    workflow: '.github/workflows/local-e2e.yml',
    suiteMarker: 'SUITE="$RUNNER_TEMP/webkit-suite"',
    stripPrefix: '',
    entries: ['playwright.release.config.ts', ...tsFilesIn('e2e/release')],
  },
  {
    workflow: '.github/workflows/release-e2e.yml',
    suiteMarker: 'SUITE="$RUNNER_TEMP/release-e2e"',
    stripPrefix: 'apps/web/',
    entries: ['playwright.release.config.ts', ...tsFilesIn('e2e/release')],
  },
  {
    workflow: '.github/workflows/prod-signed-in.yml',
    suiteMarker: 'SUITE="$RUNNER_TEMP/release-e2e"',
    stripPrefix: 'apps/web/',
    entries: ['playwright.release.config.ts', ...tsFilesIn('e2e/release')],
  },
  {
    workflow: '.github/workflows/upload-formats-qa.yml',
    suiteMarker: 'SUITE="$RUNNER_TEMP/formats-e2e"',
    stripPrefix: 'apps/web/',
    entries: ['playwright.formats-qa.config.ts', ...tsFilesIn('e2e/manual'), ...tsFilesIn('e2e/release')],
  },
];

// Kept in step with ALL_BROWSERS in apps/web/playwright.release.config.ts
const ALL_BROWSERS =
  /(anonymous-console|arabic-hydration|realtime-toasts|admin-content|embed-frame-sound|autofill-forms|collaborations|acting-as-stays|studio-[\w-]+)\.spec\.ts$/;

const STATIC_IMPORT_RE =
  /^\s*(?:import|export)\s+(?!type\b)(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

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

const STR_OR_COMMENT = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

function stripComments(source: string): string {
  return source.replace(STR_OR_COMMENT, (m) => (m.startsWith('/') ? ' ' : m));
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
  for (const re of [STATIC_IMPORT_RE, DYNAMIC_IMPORT_RE, REQUIRE_RE]) {
    for (const match of source.matchAll(re)) {
      const spec = match[1];
      if (spec) specs.push(spec);
    }
  }
  return specs;
}

function isStandaloneSpec(relFile: string): boolean {
  if (!relFile.endsWith('.spec.ts')) return true;
  if (ALL_BROWSERS.test(relFile)) return true;
  const placement = SPEC_PLACEMENT[`apps/web/${relFile}`]?.placement;
  return placement === 'deployed';
}

/**
 * Extract the exact files and recursive directories copied into $SUITE by the workflow block
 * starting at `suiteMarker`. Comments and unrelated lines are ignored; each `cp` command's
 * source paths are mapped to their destination path inside $SUITE.
 */
function parseCopiedSuitePaths(workflowContent: string, suiteMarker: string, stripPrefix: string): {
  files: Set<string>;
  dirs: Set<string>;
} {
  const lines = workflowContent.split('\n');
  const startIdx = lines.findIndex((line) => line.includes(suiteMarker));
  assert.notEqual(startIdx, -1, `Could not find "${suiteMarker}"`);

  const baseIndent = lines[startIdx]!.match(/^(\s*)/)?.[1].length ?? 0;
  const files = new Set<string>();
  const dirs = new Set<string>();

  for (let i = startIdx + 1; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const indent = raw.match(/^(\s*)/)?.[1].length ?? 0;
    if (indent < baseIndent) break;
    if (trimmed.startsWith('#')) continue;
    // Strip inline shell comments outside quotes
    const cmd = trimmed.replace(/\s+#.*$/, '').trim();
    if (!cmd.startsWith('cp ')) continue;

    const tokens = cmd.split(/\s+/).slice(1);
    const recursive = tokens.includes('-R') || tokens.includes('-r');
    const args = tokens.filter((t) => !t.startsWith('-'));
    if (args.length < 2) continue;

    const rawDest = args[args.length - 1]!;
    // Single quotes suppress shell expansion of $SUITE; only unquoted or double-quoted expand.
    if (rawDest.startsWith("'") && rawDest.endsWith("'")) continue;
    const destToken = rawDest.replace(/^"|"$/g, '');
    if (!destToken.startsWith('$SUITE/')) continue;
    const destDir = destToken.slice('$SUITE/'.length).replace(/\/+$/, '');

    for (const srcRaw of args.slice(0, -1)) {
      const src = srcRaw.replace(/^["']|["']$/g, '');
      if (stripPrefix && !src.startsWith(stripPrefix)) continue;
      const relSrc = stripPrefix ? src.slice(stripPrefix.length) : src;
      const base = relSrc.split('/').pop()!;
      const destPath = normalize(destDir ? `${destDir}/${base}` : base);
      // Only count copies that land at the same relative path under $SUITE as under apps/web
      if (destPath !== normalize(relSrc)) continue;
      if (recursive) {
        dirs.add(`${destPath}/`);
      } else {
        files.add(destPath);
      }
    }
  }

  return { files, dirs };
}

function isCopiedIntoSuite(relFile: string, copied: { files: Set<string>; dirs: Set<string> }): boolean {
  const norm = normalize(relFile);
  if (copied.files.has(norm)) return true;
  for (const dir of copied.dirs) {
    if (norm.startsWith(dir)) return true;
  }
  return false;
}

describe('standalone release E2E suite', () => {
  const allSeeds = [
    'playwright.release.config.ts',
    'playwright.formats-qa.config.ts',
    ...tsFilesIn('e2e/release'),
    ...tsFilesIn('e2e/manual'),
  ];
  const standaloneSeeds = allSeeds.filter(isStandaloneSpec);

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

  for (const suite of WORKFLOW_SUITES) {
    it(`${suite.workflow} copies every relative import reached by its standalone suite`, () => {
      const content = readFileSync(join(ROOT, suite.workflow), 'utf8');
      const copied = parseCopiedSuitePaths(content, suite.suiteMarker, suite.stripPrefix);

      const visited = new Set<string>();
      const missing = new Set<string>();
      const queue = [...suite.entries];
      while (queue.length > 0) {
        const current = queue.pop()!;
        if (visited.has(current)) continue;
        visited.add(current);
        if (!isCopiedIntoSuite(current, copied)) {
          missing.add(current);
        }
        for (const spec of runtimeImports(current)) {
          if (!spec.startsWith('.')) continue;
          const target = resolveTsTarget(current, spec);
          if (!isCopiedIntoSuite(target, copied)) {
            missing.add(target);
          }
          queue.push(target);
        }
      }

      assert.deepEqual(
        [...missing].sort(),
        [],
        `${suite.workflow} must copy these files to the matching paths inside $SUITE`,
      );
    });
  }
});
