/**
 * A table's sideways scroll box must be positioned (`relative`). Screen-reader-only text in a table
 * (`sr-only`: a column header with no visible label, a caption) is `position: absolute`. In a scroll box
 * that is not positioned, its containing block is outside the box, so the box does not clip it: it sits at
 * its place in the table's far column and widens the whole page. On a phone the Errors page's "Index out
 * of sync" table (Rebuild column header) made the page 624px wide at 390px, and the browser zoomed the
 * page out.
 *
 * Read with the TypeScript parser, not a pattern: className anywhere among the attributes, tags over
 * several lines, single or double quotes, templates, shared class constants (`tableWrapClass`,
 * `cardTable.wrap`), any wrapper element, and files of any length.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const SRC = join(__dirname, '..', 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(p)) out.push(p);
  }
  return out;
}

type Source = { file: string; text: string };

/** Resolve local names and named imports in the same module scope as the application. */
function scan(sources: Source[]): string[] {
  const options: ts.CompilerOptions = {
    jsx: ts.JsxEmit.Preserve, moduleDetection: ts.ModuleDetectionKind.Force, noLib: true, types: [], noResolve: true,
    paths: { '@/*': [join(SRC, '*')] }, moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host = ts.createCompilerHost(options, true);
  const files = new Map(sources.map(({ file, text }) => [resolve(SRC, file), text]));
  host.readFile = (path) => files.get(path);
  host.fileExists = (path) => files.has(path);
  const program = ts.createProgram([...files.keys()], options, host);
  const checker = program.getTypeChecker();
  return program.getSourceFiles().flatMap((sf) => unpositionedScrollBoxes(sf, checker));
}

function combinations(parts: string[][], separator: string): string[] {
  return parts.reduce((prefixes, choices) => prefixes.flatMap((prefix) => choices.map((choice) => prefix + separator + choice)), ['']);
}

function classesOf(node: ts.Node | undefined, checker: ts.TypeChecker, seen = new Set<ts.Node>()): string[] {
  if (!node || seen.has(node)) return [''];
  const read = (child?: ts.Node) => classesOf(child, checker, new Set(seen).add(node));
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return read(node.expression);
  if (ts.isTemplateExpression(node)) return combinations([[node.head.text], ...node.templateSpans.flatMap((s) => [read(s.expression), [s.literal.text]])], '');
  if (ts.isConditionalExpression(node)) return [...read(node.whenTrue), ...read(node.whenFalse)];
  if (ts.isBinaryExpression(node)) {
    if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return combinations([read(node.left), read(node.right)], '');
    if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return ['', ...read(node.right)];
    return [...read(node.left), ...read(node.right)];
  }
  if (ts.isCallExpression(node)) return combinations(node.arguments.map(read), ' ');
  if (ts.isArrayLiteralExpression(node)) return combinations(node.elements.map(read), ' ');
  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
    let symbol = checker.getSymbolAtLocation(ts.isIdentifier(node) ? node : node.name);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const decl = symbol?.valueDeclaration;
    if (decl && (ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl))) return read(decl.initializer);
  }
  return [''];
}

const tagOf = (el: ts.JsxElement | ts.JsxSelfClosingElement) => ts.isJsxElement(el) ? el.openingElement : el;
const scrolls = new Set(['overflow-x-auto', 'overflow-auto', 'overflow-x-scroll', 'overflow-scroll']);

function unpositionedScrollBoxes(sf: ts.SourceFile, checker: ts.TypeChecker): string[] {
  const issues = new Set<string>();
  function classes(el: ts.JsxElement | ts.JsxSelfClosingElement) {
    const attr = tagOf(el).attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === 'className');
    return classesOf(attr?.initializer, checker).map((value) => value.split(/\s+/));
  }
  function needsContainment(node: ts.Node): boolean {
    if ((ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) && classes(node).some((tokens) =>
      tokens.some((token) => ['stack-table', 'absolute', 'sr-only'].includes(token.split(':').pop()!)))) return true;
    return !!ts.forEachChild(node, (child) => needsContainment(child) || undefined);
  }
  function report(node: ts.Node) {
    issues.add(`${relative(SRC, sf.fileName)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
  }
  function visit(node: ts.Node) {
    if ((ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) && tagOf(node).tagName.getText() === 'table') {
      let contained = false;
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (!ts.isJsxElement(parent)) continue;
        const alternatives = classes(parent);
        const scrolling = alternatives.filter((tokens) => tokens.some((t) => scrolls.has(t.split(':').pop()!)));
        if (scrolling.some((tokens) => !tokens.includes('relative'))) report(tagOf(parent));
        if (alternatives.every((tokens) => tokens.includes('relative'))) contained = true;
        if (scrolling.length === alternatives.length) {
          contained = true;
          break;
        }
      }
      if (!contained && needsContainment(node)) report(tagOf(node));
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return [...issues];
}

describe('table scroll boxes clip their screen-reader-only text', () => {
  it('positions table scroll boxes and contains stacked tables and absolute content', () => {
    const sources = walk(SRC).map((file) => ({ file, text: readFileSync(file, 'utf8') }));
    assert.deepEqual(scan(sources), []);
  });

  const th = '<thead><tr><th><span className="sr-only">Rebuild</span></th></tr></thead>';
  const check = (src: string, extra = '') => scan([{ file: 'x.tsx', text: extra + src }]);

  it('requires containment for stacked tables, including bare tables', () => {
    assert.equal(check('const A = <div className="overflow-x-auto"><table className="stack-table" /></div>').length, 1);
    assert.equal(check('const A = <table className="stack-table" />').length, 1);
    assert.equal(check('const A = <div className={ok ? "relative overflow-x-auto" : "overflow-x-auto"}><table /></div>').length, 1);
  });

  it('checks imported wrapper and table classes', () => {
    assert.deepEqual(scan([
      { file: 'classes.ts', text: 'export const wrap = "overflow-x-auto"; export const stack = { name: "stack-table" };' },
      { file: 'consumer.tsx', text: 'import { wrap as box, stack } from "@/classes"; const A = <div className={box}><table /></div>;\nconst B = <table className={stack.name} />;' },
    ]), ['consumer.tsx:1', 'consumer.tsx:2']);
  });

  it('resolves identically named constants in their own files', () => {
    const component = 'const A = <div className={wrap}><table /></div>';
    assert.deepEqual(scan([
      { file: 'a.tsx', text: 'const wrap = "relative overflow-x-auto";' + component },
      { file: 'b.tsx', text: 'const wrap = "overflow-x-auto";' + component },
    ]), ['b.tsx:1']);
  });

  it('flags a box that is not positioned, and passes a positioned one', () => {
    assert.equal(check(`const A = () => <div className="overflow-x-auto"><table>${th}</table></div>;`).length, 1);
    assert.deepEqual(check(`const A = () => <div className="relative overflow-x-auto"><table>${th}</table></div>;`), []);
    assert.equal(check('const A = () => <div className="overflow-x-auto"><table /></div>;').length, 1);
  });

  it('reads className anywhere, over several lines, in single quotes, templates and conditions, on any element', () => {
    assert.equal(check(`const A = () => (\n  <section\n    role="region"\n    className={'overflow-x-auto'}\n  >\n    <table>${th}</table>\n  </section>\n);`).length, 1);
    assert.equal(check(`const A = ({ x }: { x: boolean }) => <div data-a="1" className={\`\${x ? 'mb-2' : ''} md:overflow-x-auto\`}><table>${th}</table></div>;`).length, 1);
    assert.deepEqual(check(`const A = ({ x }: { x: boolean }) => <div className={x ? 'relative overflow-x-auto' : 'relative overflow-x-auto p-2'}><table>${th}</table></div>;`), []);
  });

  it('resolves shared class constants, plain and as object members', () => {
    const consts = "const tableWrapClass = 'bg-surface overflow-x-auto';\nconst cardTable = { wrap: 'md:overflow-x-auto', head: 'sr-only md:not-sr-only' } as const;\n";
    assert.equal(check(`const A = () => <div className={tableWrapClass}><table>${th}</table></div>;`, consts).length, 1);
    assert.equal(check('const A = () => <div className={cardTable.wrap}><table><thead className={cardTable.head}><tr><th>a</th></tr></thead></table></div>;', consts).length, 1);
    const fixed = "const tableWrapClass = 'relative bg-surface overflow-x-auto';\n";
    assert.deepEqual(check(`const A = () => <div className={tableWrapClass}><table>${th}</table></div>;`, fixed), []);
  });

  it('has no size limit: a table far down a long file is still checked', () => {
    const filler = `const filler = '${'x'.repeat(20000)}';\n`;
    assert.equal(check(`${filler}const A = () => <div className="overflow-x-auto"><p>${'y'.repeat(9000)}</p><table>${th}</table></div>;`).length, 1);
  });
});
