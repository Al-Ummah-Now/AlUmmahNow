/**
 * Specs that are written but that no run picks up. A `local` spec (apps/web/e2e/test-utils/placement.ts) runs when:
 *
 * - it is in a folder with its own Playwright config (e2e/player, themes, qaf, release; all of admin-web): a workflow
 *   that starts without a person runs that config. The release and admin configs must read placement.ts itself,
 *   not a list of their own;
 * - anywhere else under apps/web/e2e: LOCAL_WEB_SPECS lists it, which is all the web suite runs on the local stack;
 * - and, if the whole file is skipped without an environment variable, that workflow sets the variable.
 *
 * Pure: the caller reads the files, so the tests can show each case failing. Checked on every pull request
 * (scripts/qa/__tests__/e2e-placement.test.ts). It cannot see a spec left out by a project's testMatch or testIgnore.
 */
export interface SpecSources {
  placement: Record<string, { placement: string }>;
  /** LOCAL_WEB_SPECS: paths relative to apps/web/e2e */
  webList: readonly string[];
  /** Repo-relative path of each playwright*.config.ts → its text */
  configs: Record<string, string>;
  /** Path of each workflow → its text */
  workflows: Record<string, string>;
  /** The text of a spec file */
  read: (spec: string) => string;
}

const WEB = 'apps/web/e2e/';
const WEB_CONFIG = 'apps/web/playwright.config.ts';
const ADMIN_CONFIG = 'apps/admin-web/playwright.config.ts';
/** What these run follows from placement.ts */
const READS_PLACEMENT = ['apps/web/playwright.release.config.ts', ADMIN_CONFIG];

/** The config that runs a spec: the one whose testDir is the spec's folder, else the web suite's. */
function configOf(spec: string, configs: Record<string, string>): string {
  if (!spec.startsWith(WEB)) return ADMIN_CONFIG;
  const own = Object.keys(configs).find((path) => {
    const dir = /testDir: '\.\/e2e\/([\w-]+)'/.exec(configs[path])?.[1];
    return path.startsWith('apps/web/') && dir !== undefined && spec.startsWith(`${WEB}${dir}/`);
  });
  return own ?? WEB_CONFIG;
}

/** Starts without a person: on a pull request, a push, a schedule, or as part of another workflow */
const startsByItself = (workflow: string) => /^ {2}(pull_request|push|schedule|workflow_call):/m.test(workflow);

/** The workflows that run a config by its file name; the default one (playwright.config.ts) has no name to look for. */
function workflowsOf(config: string, workflows: Record<string, string>): string[] {
  const name = config.split('/').pop()!;
  const runs = name === 'playwright.config.ts' ? 'playwright test' : `-c ${name}`;
  return Object.values(workflows).filter((text) => startsByItself(text) && text.includes(runs));
}

/** One line per fault; empty when every `local` spec runs. */
export function neverRun({ placement, webList, configs, workflows, read }: SpecSources): string[] {
  const faults: string[] = [];
  const local = Object.keys(placement).filter((spec) => placement[spec].placement === 'local').sort();
  const listed = new Set(webList.map((path) => WEB + path));

  for (const spec of local) {
    const config = configOf(spec, configs);
    if (config === WEB_CONFIG && !listed.has(spec)) {
      faults.push(`${spec}: placed local, but missing from LOCAL_WEB_SPECS (apps/web/e2e/test-utils/local-web-specs.ts), so it never runs`);
      continue;
    }
    const runs = workflowsOf(config, workflows);
    if (runs.length === 0) {
      faults.push(`${spec}: no workflow runs ${config}`);
      continue;
    }
    const needs = /^test\.skip\(!process\.env\.(\w+)/m.exec(read(spec))?.[1];
    if (needs && !runs.some((text) => new RegExp(`^ +${needs}: `, 'm').test(text))) {
      faults.push(`${spec}: skipped without ${needs}, which no workflow that runs ${config} sets`);
    }
  }

  for (const spec of [...listed].sort()) {
    if (placement[spec]?.placement !== 'local') faults.push(`${spec}: in LOCAL_WEB_SPECS, but not placed local in placement.ts`);
    else if (configOf(spec, configs) !== WEB_CONFIG) faults.push(`${spec}: in LOCAL_WEB_SPECS, but ${configOf(spec, configs)} runs it`);
  }

  for (const config of READS_PLACEMENT) {
    if (!/Object\.keys\(SPEC_PLACEMENT\)/.test(configs[config] ?? '')) faults.push(`${config}: no longer takes its specs from placement.ts`);
  }
  return faults;
}
