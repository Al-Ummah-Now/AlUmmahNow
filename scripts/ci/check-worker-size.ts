/**
 * Stops a Worker that Cloudflare would refuse to deploy at the pull request instead of on main.
 *
 * The bundle comes from a wrangler dry run with the app's own config, so these are the files a deploy
 * uploads. Cloudflare refuses source maps over 60 MiB together and a Worker over 10 MB gzipped; the check
 * fails before that, and names the largest parts of the bundle so the cause is quick to find.
 *
 * For the API it also guards the start of an instance (START_LIMITS).
 *
 * Usage, for the two sites after `opennextjs-cloudflare build`:
 *   node --experimental-strip-types scripts/ci/check-worker-size.ts apps/admin-web
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIB = 1024 * 1024;
const MB = 1_000_000;

/** What Cloudflare refuses, and where this check stops. Raise the second only with a reason. */
export const LIMITS = {
  sourceMaps: { cloudflare: 60 * MIB, fail: 55 * MIB },
  gzip: { cloudflare: 10 * MB, fail: 9.5 * MB },
} as const;

/**
 * Workers whose start visitors wait for (docs/operations/page-speed.md): a new instance downloads and parses all of
 * the Worker and runs its top level before it answers. The compressed size, where this check stops.
 */
export const START_LIMITS: Readonly<Record<string, { gzip: number }>> = { 'api-videos': { gzip: 3.3 * MB } };

export interface WorkerSize {
  /** All source maps together, in bytes. */
  sourceMaps: number;
  /** The code gzipped, in bytes: wrangler's own number. */
  gzip: number;
  /** Modules of ours that the bundler wrapped in a function, by path. */
  wrapped?: string[];
}

/**
 * Our own modules that esbuild put in a function of their own. It does that to a module loaded with import() and to
 * everything that one needs, because there is one file: the code is still parsed at the start and mostly run too, only
 * through these functions, which is slower (954 of them cost the API about 35 of 250 ms).
 */
export function wrappedModules(code: string): string[] {
  return [...code.matchAll(/= __esm\(\{\s*"([^"]+)"/g)].map((m) => m[1]!).filter((name) => /^(?:\.\.\/)*(?:src|packages)\//.test(name));
}

/** The gzip size in wrangler's "Total Upload: 40671.36 KiB / gzip: 8286.20 KiB", in bytes. */
export function gzipOf(output: string): number {
  const match = /Total Upload:[^\n]*?\/ gzip:\s*([\d.]+)\s*(B|KiB|MiB)/.exec(output);
  if (!match) throw new Error('wrangler did not print "Total Upload: … / gzip: …": did its output change?');
  return Math.round(Number(match[1]) * { B: 1, KiB: 1024, MiB: MIB }[match[2] as 'B' | 'KiB' | 'MiB']);
}

/** The source maps under `dir`, together. */
export function sourceMapBytes(dir: string): number {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.map'))
    .reduce((sum, name) => sum + readFileSync(join(dir, name)).length, 0);
}

const mib = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`;
const mb = (bytes: number) => `${(bytes / MB).toFixed(2)} MB`;

/** One line per limit this Worker is over; none when it can be deployed with room to spare. */
export function problems(app: string, size: WorkerSize): string[] {
  const out: string[] = [];
  if (size.sourceMaps > LIMITS.sourceMaps.fail) {
    out.push(`${app}: the source maps are ${mib(size.sourceMaps)}, over our ${mib(LIMITS.sourceMaps.fail)} (Cloudflare refuses the deploy at ${mib(LIMITS.sourceMaps.cloudflare)}).`);
  }
  if (size.gzip > LIMITS.gzip.fail) {
    out.push(`${app}: the Worker is ${mb(size.gzip)} gzipped, over our ${mb(LIMITS.gzip.fail)} (Cloudflare refuses the deploy at ${mb(LIMITS.gzip.cloudflare)}).`);
  }
  const start = START_LIMITS[app];
  if (start && size.gzip > start.gzip) {
    out.push(`${app}: the Worker is ${mb(size.gzip)} gzipped, over the ${mb(start.gzip)} set for a quick start. Data belongs in a text file or in storage, not in the code. Raise the limit only with a reason.`);
  }
  if (start && size.wrapped?.length) {
    out.push(`${app}: ${size.wrapped.length} of our modules are wrapped in functions, because one of them is loaded with import(): ${size.wrapped.slice(0, 3).join(', ')}${size.wrapped.length > 3 ? ', …' : ''}. Import it at the top of the file instead; in one bundled file import() saves nothing.`);
  }
  return out;
}

interface Metafile {
  outputs: Record<string, { bytes: number; inputs: Record<string, { bytesInOutput: number }> }>;
}

/** The largest inputs of OpenNext's bundle: the same texts or package in several chunks shows here. */
export function largestInputs(meta: Metafile, count = 12): { name: string; bytes: number }[] {
  const total = new Map<string, number>();
  for (const output of Object.values(meta.outputs)) {
    for (const [name, input] of Object.entries(output.inputs)) total.set(name, (total.get(name) ?? 0) + input.bytesInOutput);
  }
  return [...total].map(([name, bytes]) => ({ name: name.replace(/^.*\/(?=\.next\/|node_modules\/)/, ''), bytes })).sort((a, b) => b.bytes - a.bytes).slice(0, count);
}

function metafile(appDir: string, app: string): Metafile | undefined {
  const path = join(appDir, '.open-next/server-functions/default/apps', app, 'handler.mjs.meta.json');
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Metafile) : undefined;
}

/** The wrangler this app is deployed with. */
function wranglerOf(appDir: string): string {
  const manifest = createRequire(join(appDir, 'package.json')).resolve('wrangler/package.json');
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { wrangler: string } };
  return join(dirname(manifest), bin.wrangler);
}

export function measure(appDir: string): WorkerSize {
  const outDir = mkdtempSync(join(tmpdir(), 'worker-size-'));
  try {
    const run = spawnSync(process.execPath, [wranglerOf(appDir), 'deploy', '--dry-run', '--outdir', outDir], { cwd: appDir, encoding: 'utf8', maxBuffer: 64 * MIB, env: { ...process.env, NO_COLOR: '1' } });
    if (run.status !== 0) throw new Error(`The wrangler dry run failed:\n${run.stdout ?? ''}${run.stderr ?? ''}${run.error?.message ?? ''}`);
    const sourceMaps = sourceMapBytes(outDir);
    if (!sourceMaps) throw new Error('The dry run wrote no source maps: is upload_source_maps still on? The Errors page needs them.');
    const entry = join(outDir, 'index.js');
    return { sourceMaps, gzip: gzipOf(run.stdout + run.stderr), wrapped: existsSync(entry) ? wrappedModules(readFileSync(entry, 'utf8')) : [] };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

function main(dir: string | undefined): number {
  if (!dir) {
    process.stderr.write('Usage: check-worker-size.ts <app directory>\n');
    return 2;
  }
  const appDir = resolve(dir);
  const app = appDir.split('/').pop()!;
  const size = measure(appDir);
  const line = `${app}: source maps ${mib(size.sourceMaps)} (limit ${mib(LIMITS.sourceMaps.fail)}), gzip ${mb(size.gzip)} (limit ${mb(START_LIMITS[app]?.gzip ?? LIMITS.gzip.fail)})`;
  process.stdout.write(`${line}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Worker size, ${line}\n`);

  const found = problems(app, size);
  if (!found.length) return 0;
  for (const problem of found) process.stdout.write(`${process.env.GITHUB_ACTIONS ? '::error::' : 'ERROR: '}${problem}\n`);
  const meta = metafile(appDir, app);
  if (meta) {
    process.stdout.write('The largest parts of the bundle. The same module in several chunks is usually the cause: import it dynamically by its own path, or keep one copy for the server (apps/admin-web/src/i18n/dictionaries.server.ts).\n');
    for (const { name, bytes } of largestInputs(meta)) process.stdout.write(`  ${mb(bytes).padStart(9)}  ${name}\n`);
  }
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv[2]));
