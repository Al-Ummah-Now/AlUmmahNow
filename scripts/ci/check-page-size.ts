/**
 * Stops a pull request that makes a page much heavier: the JavaScript a browser loads for it (gzipped), and the
 * server code that has to be read before it can answer when nothing is warm.
 *
 * The usual cause is not a big feature but one import that brings a whole package along, so the limits are fixed
 * numbers a little above today's sizes. The build is the same for the same code, so the check never flickers.
 *
 * Usage, after the site's build:
 *   node --experimental-strip-types scripts/ci/check-page-size.ts apps/web
 */
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';

export interface PageSize {
  /** Browser JavaScript of the page and the layouts around it, gzipped, in KB */
  browser: number;
  /** Server code loaded for the page, in KB */
  server: number;
  /** Its heaviest server files, for the error text */
  heaviest?: string[];
}

/** KB per page. `*` is every page without its own line. Raise one only with a reason in the pull request. */
export const LIMITS: Record<string, Record<string, PageSize>> = {
  web: {
    '[locale]/page': { browser: 700, server: 3250 },
    '[locale]/video/[id]/page': { browser: 1080, server: 3490 },
    'embed/v/[id]/page': { browser: 905, server: 3215 },
    '*': { browser: 1290, server: 4130 },
  },
  'admin-web': {
    '(protected)/videos/page': { browser: 830, server: 740 },
    '*': { browser: 845, server: 1000 },
  },
};

const CLIENT_MANIFEST = '_client-reference-manifest.js';

/** The scripts a page's client components load, from the manifest Next writes beside the page. */
export function browserFiles(manifest: string): string[] {
  const scope: { __RSC_MANIFEST?: Record<string, { clientModules?: Record<string, { chunks?: unknown[] }> }> } = {};
  runInNewContext(manifest, { globalThis: scope, self: scope });
  const page = Object.values(scope.__RSC_MANIFEST ?? {})[0];
  if (!page?.clientModules) throw new Error('No clientModules in a page manifest: did the output of Next change?');
  const files = new Set<string>();
  for (const { chunks = [] } of Object.values(page.clientModules)) {
    for (const chunk of chunks) {
      // CI's builds add the deployment: static/chunks/7.js?dpl=…
      const file = typeof chunk === 'string' ? chunk.split('?')[0]! : '';
      if (file.endsWith('.js')) files.add(decodeURI(file).replace(/^\/?_next\//, ''));
    }
  }
  return [...files];
}

/**
 * The server files a page's entry loads, from the site's .next folder.
 * - webpack (web): the list in its last `.X(0,[1,2,3],…)`. The minifier writes 7000 as 7e3.
 * - Turbopack (admin-web): the runtime it requires and one `R.c("server/chunks/…")` per file.
 */
export function serverFiles(entry: string): string[] {
  const runtime = entry.match(/^var R=require\("(?:\.\.\/)+(chunks\/[^"]+)"\)/);
  if (runtime) {
    const files = [...entry.matchAll(/\bR\.c\(("[^"]+")\)/g)].map(([, file]) => JSON.parse(file!) as string);
    if (files.length) return [...new Set([`server/${runtime[1]}`, ...files])];
  }
  const list = [...entry.matchAll(/\.X\((?:void 0|0),\s*\[([^\]]*)\]/g)].pop();
  if (!list) throw new Error('No chunk list in a page entry: did the output of Next change?');
  return list[1]!.split(',').map((id) => id.trim()).filter(Boolean).map((id) => `server/chunks/${Number(id)}.js`);
}

/** Every page of a built site, by its path under `app/`. */
export function measure(nextDir: string): Map<string, PageSize> {
  const cache = new Map<string, number>();
  const size = (file: string, gzip: boolean): number => {
    const key = `${gzip}:${file}`;
    if (!cache.has(key)) {
      const bytes = readFileSync(join(nextDir, file));
      cache.set(key, gzip ? gzipSync(bytes).length : bytes.length);
    }
    return cache.get(key)!;
  };
  const { rootMainFiles } = JSON.parse(readFileSync(join(nextDir, 'build-manifest.json'), 'utf8')) as { rootMainFiles: string[] };
  const pages = new Map<string, PageSize>();
  for (const name of readdirSync(join(nextDir, 'server/app'), { recursive: true, encoding: 'utf8' })) {
    if (!name.endsWith(`page${CLIENT_MANIFEST}`)) continue;
    const page = name.slice(0, -CLIENT_MANIFEST.length);
    const entry = `server/app/${page}.js`;
    const browser = new Set([...rootMainFiles, ...browserFiles(readFileSync(join(nextDir, 'server/app', name), 'utf8'))]);
    const server = [entry, ...serverFiles(readFileSync(join(nextDir, entry), 'utf8'))];
    pages.set(page, {
      browser: [...browser].reduce((sum, file) => sum + size(file, true), 0) / 1024,
      server: server.reduce((sum, file) => sum + size(file, false), 0) / 1024,
      heaviest: server.sort((a, b) => size(b, false) - size(a, false)).slice(0, 8).map((file) => `${file.split('/').pop()} ${kb(size(file, false) / 1024)}`),
    });
  }
  if (!pages.size) throw new Error('No pages found: did the output of Next change?');
  return pages;
}

const kb = (n: number) => `${Math.round(n)} KB`;

/** One line per page over its limit, and per limit whose page is gone. */
export function problems(pages: Map<string, PageSize>, limits: Record<string, PageSize>): string[] {
  const out = Object.keys(limits).filter((page) => page !== '*' && !pages.has(page)).map((page) => `${page}: no such page any more. Take its limit out of scripts/ci/check-page-size.ts, or give it the new path.`);
  for (const [page, size] of pages) {
    const limit = limits[page] ?? limits['*']!;
    if (size.browser > limit.browser) out.push(`${page}: a browser loads ${kb(size.browser)} of JavaScript (gzipped), over our ${kb(limit.browser)}.`);
    if (size.server > limit.server) out.push(`${page}: the server loads ${kb(size.server)} of code, over our ${kb(limit.server)}.${size.heaviest ? ` Heaviest files: ${size.heaviest.join(', ')}.` : ''}`);
  }
  return out;
}

export const ADVICE = `What to do:
- Look at the imports this pull request adds. One import often brings a whole package or every language of the texts.
- @al-ummah/shared-types: import names from it normally, never \`import *\` or \`await import()\` of the whole package. A new module that does something when it is loaded belongs in its package.json "sideEffects".
- Code a visitor needs only after a click or further down: load it with next/dynamic.
- Code only the server needs: keep it out of files with 'use client'.
- The page really needs it: raise its number in scripts/ci/check-page-size.ts by what it needs, and say why in the pull request.`;

function main(dir: string | undefined): number {
  const app = dir ? resolve(dir).split('/').pop()! : '';
  const limits = LIMITS[app];
  if (!dir || !limits) {
    process.stderr.write(`Usage: check-page-size.ts <${Object.keys(LIMITS).map((name) => `apps/${name}`).join(' | ')}>\n`);
    return 2;
  }
  const nextDir = join(resolve(dir), '.next');
  if (!existsSync(nextDir)) throw new Error(`${nextDir} is missing: build the site first`);
  const pages = measure(nextDir);
  const lines = Object.entries(limits).map(([page, limit]) => {
    const rest = [...pages].filter(([name]) => !(name in limits)).map(([, size]) => size);
    const size = page === '*' ? { browser: Math.max(...rest.map((s) => s.browser)), server: Math.max(...rest.map((s) => s.server)) } : pages.get(page);
    return size ? `${app} ${page === '*' ? `heaviest of the other ${rest.length} pages` : page}: browser ${kb(size.browser)} (limit ${kb(limit.browser)}), server ${kb(size.server)} (limit ${kb(limit.server)})` : '';
  }).filter(Boolean);
  process.stdout.write(`${lines.join('\n')}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.map((line) => `Page size, ${line}`).join('\n\n')}\n`);
  const found = problems(pages, limits);
  if (!found.length) return 0;
  for (const problem of found.slice(0, 20)) process.stdout.write(`${process.env.GITHUB_ACTIONS ? '::error::' : 'ERROR: '}${app} ${problem}\n`);
  if (found.length > 20) process.stdout.write(`and ${found.length - 20} more\n`);
  process.stdout.write(`${ADVICE}\n`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv[2]));
