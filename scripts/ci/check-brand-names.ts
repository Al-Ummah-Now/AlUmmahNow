/**
 * A brand's name and domains come from the tenant (wiki AUN-TENANTS, rule 6): copy says `{brand}`, code asks
 * packages/tenancy for the host. This fails on a hard-coded Al Ummah Now name or domain in the apps' and
 * packages' source, which another brand's visitors would see or be sent to.
 *
 * Comments, tests, database migrations and deploy settings (wrangler files) are not read. What must stay is in
 * brand-names-allowlist.json: each reason with its files and how many each may have. A count can't grow; when
 * it shrinks, the list has to be updated in the same change (run with --write).
 *
 * Usage: node --experimental-strip-types scripts/ci/check-brand-names.ts [--write]
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const ALLOWLIST = 'scripts/ci/brand-names-allowlist.json';

/** The name in either language (with ordinary or no-break spaces), written as one word, and every domain. Cloudflare resource names (`al-ummah-now-media`) are not shown. */
const NAME = /al[ \u00a0-]?ummah[ \u00a0]?now|alummahnow|(?:ا|ل)لأمة[ \u00a0]الآن/giu;

const CODE = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const TEXT = new Set(['.json', '.webmanifest', '.html', '.css', '.txt', '.xml', '.svg']);
const SKIP_DIR = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'migrations', 'test', 'tests', 'e2e', 'fixtures']);
const SKIP_FILE = /\.(?:test|spec)\.[a-z]+$|\.d\.ts$|^(?:package|tsconfig[\w.-]*|wrangler[\w.-]*)\.jsonc?$|^CHANGELOG/;

export interface Finding {
  file: string;
  line: number;
  text: string;
}
/** reason → file → how many */
export type Allowlist = Record<string, Record<string, number>>;

const count = (text: string): number => text.match(NAME)?.length ?? 0;

/** The text of a script that runs: its strings, templates, regular expressions and JSX text. Not comments, names or import paths. */
function strings(file: string, text: string): { at: number; value: string }[] {
  const kind = /x$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const out: { at: number; value: string }[] = [];
  const visit = (node: ts.Node): void => {
    const path = node.parent && (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent) || ts.isExternalModuleReference(node.parent));
    if (!path && (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node) || ts.isRegularExpressionLiteral(node))) {
      // An escaped dot or no-break space still spells the name
      out.push({ at: node.getStart(source), value: node.text.replaceAll('\\.', '.') });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

export function scanText(file: string, text: string): Finding[] {
  const lineOf = (at: number) => text.slice(0, at).split('\n').length;
  if (!count(text.replaceAll('\\u00a0', '\u00a0'))) return [];
  const readable = extname(file) === '.css' ? text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')) : text;
  const found = CODE.has(extname(file)) ? strings(file, text) : [{ at: 0, value: readable }];
  return found.flatMap(({ at, value }) => {
    const hits = [...value.matchAll(NAME)];
    return hits.map((hit) => ({ file, line: lineOf(at) + value.slice(0, hit.index).split('\n').length - 1, text: value.slice(Math.max(0, hit.index - 40), hit.index + 60).replace(/\s+/g, ' ').trim() }));
  });
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.') || SKIP_DIR.has(name) || /^__.*__$/.test(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if ((CODE.has(extname(name)) || TEXT.has(extname(name))) && !SKIP_FILE.test(name)) out.push(path);
  }
}

export function scanRepo(root: string): Finding[] {
  const files: string[] = [];
  for (const group of ['apps', 'packages']) walk(join(root, group), files);
  return files.sort().flatMap((path) => scanText(relative(root, path), readFileSync(path, 'utf8')));
}

export function problems(findings: Finding[], allowed: Allowlist): string[] {
  const out: string[] = [];
  const limits = new Map<string, number>();
  for (const [reason, files] of Object.entries(allowed)) {
    if (reason.trim().split(/\s+/).length < 4) out.push(`${ALLOWLIST}: "${reason}" doesn't say why its files keep the name`);
    for (const [file, n] of Object.entries(files)) {
      if (limits.has(file)) out.push(`${ALLOWLIST}: ${file} is listed twice`);
      limits.set(file, n);
    }
  }
  const byFile = Map.groupBy(findings, (f) => f.file);
  for (const [file, hits] of byFile) {
    const limit = limits.get(file) ?? 0;
    if (hits.length > limit) {
      out.push(`${file}: ${hits.length} hard-coded brand names or domains${limit ? `, ${limit} allowed` : ''}`, ...hits.map((h) => `  ${h.file}:${h.line}  ${h.text}`));
    }
  }
  for (const [file, limit] of limits) {
    const n = byFile.get(file)?.length ?? 0;
    if (n < limit) out.push(`${ALLOWLIST}: ${file} now has ${n}, not ${limit}; run pnpm check:brand-names --write`);
  }
  return out;
}

/** The list with each count lowered to what is left; it never adds a file or raises a count. */
export function lowered(findings: Finding[], allowed: Allowlist): Allowlist {
  const byFile = Map.groupBy(findings, (f) => f.file);
  return Object.fromEntries(
    Object.entries(allowed)
      .map(([reason, files]): [string, Record<string, number>] => [
        reason,
        Object.fromEntries(Object.entries(files).map(([file, n]): [string, number] => [file, Math.min(n, byFile.get(file)?.length ?? 0)]).filter(([, n]) => n > 0)),
      ])
      .filter(([, files]) => Object.keys(files).length > 0),
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = resolve(import.meta.dirname, '..', '..');
  const path = join(root, ALLOWLIST);
  const findings = scanRepo(root);
  let allowed = JSON.parse(readFileSync(path, 'utf8')) as Allowlist;
  if (process.argv.includes('--write')) {
    allowed = lowered(findings, allowed);
    writeFileSync(path, `${JSON.stringify(allowed, null, 2)}\n`);
  }
  const found = problems(findings, allowed);
  if (found.length) {
    console.error(found.join('\n'));
    console.error('\nA brand\'s name and domains come from its tenant: write {brand}, {brandSite}… in copy (packages/tenancy/src/copy.ts) or ask brandOfEnv(env) / brandOriginOfEnv(env, app).');
    process.exit(1);
  }
  console.log(`No new hard-coded brand names (${findings.length} allowed).`);
}
