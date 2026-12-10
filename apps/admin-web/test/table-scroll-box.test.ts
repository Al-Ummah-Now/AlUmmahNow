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
import { join, relative } from 'node:path';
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

type Classes = Map<string, string[]>;

const parse = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Every class constant: `const x = '…'` and the string members of `const x = { key: '…' }` (as `x.key`). */
export function collectClassConstants(sources: { file: string; text: string }[]): Classes {
  const out: Classes = new Map();
  const add = (name: string, value: string) => out.set(name, [...(out.get(name) ?? []), value]);
  for (const { file, text } of sources) {
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const name = node.name.text;
        const init = unwrap(node.initializer);
        const value = literal(init);
        if (value !== null) add(name, value);
        if (ts.isObjectLiteralExpression(init)) {
          for (const prop of init.properties) {
            if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) continue;
            const v = literal(unwrap(prop.initializer));
            if (v !== null) add(`${name}.${prop.name.text}`, v);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(file, text));
  }
  return out;
}

/** `x as const`, `x satisfies T`, `(x)`: the value inside. */
function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

function literal(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(' ');
  return null;
}

/** Every class a className expression can produce (both sides of a condition, each part of a template or call). */
function classesOf(node: ts.Node | undefined, constants: Classes): string {
  if (!node) return '';
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isJsxExpression(node)) return classesOf(node.expression, constants);
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.flatMap((s) => [classesOf(s.expression, constants), s.literal.text])].join(' ');
  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) return (constants.get(node.getText()) ?? []).join(' ');
  if (ts.isConditionalExpression(node)) return `${classesOf(node.whenTrue, constants)} ${classesOf(node.whenFalse, constants)}`;
  if (ts.isBinaryExpression(node)) return `${classesOf(node.left, constants)} ${classesOf(node.right, constants)}`;
  if (ts.isParenthesizedExpression(node)) return classesOf(node.expression, constants);
  if (ts.isCallExpression(node)) return node.arguments.map((a) => classesOf(a, constants)).join(' ');
  if (ts.isArrayLiteralExpression(node)) return node.elements.map((e) => classesOf(e, constants)).join(' ');
  return '';
}

const tagOf = (el: ts.JsxElement | ts.JsxSelfClosingElement) => (ts.isJsxElement(el) ? el.openingElement : el);

function classNameOf(el: ts.JsxElement | ts.JsxSelfClosingElement, constants: Classes): string {
  for (const attr of tagOf(el).attributes.properties) {
    if (ts.isJsxAttribute(attr) && attr.name.getText() === 'className') return classesOf(attr.initializer, constants);
  }
  return '';
}

/** Tokens without their variants (`md:overflow-x-auto` → `overflow-x-auto`). */
const bases = (classes: string) => classes.split(/\s+/).filter(Boolean).map((c) => c.split(':').pop()!);
const tokens = (classes: string) => classes.split(/\s+/).filter(Boolean);
const SCROLLS = new Set(['overflow-x-auto', 'overflow-auto', 'overflow-x-scroll', 'overflow-scroll']);

/** Scroll boxes around a table that holds sr-only or absolute content but are not `relative` (file:line). */
export function unpositionedScrollBoxes(file: string, text: string, constants: Classes): string[] {
  const sf = parse(file, text);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) && tagOf(node).tagName.getText() === 'table') {
      // The nearest JSX element around the table that scrolls sideways
      let box: ts.Node | undefined = node.parent;
      while (box && !(ts.isJsxElement(box) && bases(classNameOf(box, constants)).some((c) => SCROLLS.has(c)))) box = box.parent;
      if (box && ts.isJsxElement(box) && !tokens(classNameOf(box, constants)).includes('relative')) {
        let positioned = false;
        const inside = (n: ts.Node) => {
          if (positioned) return;
          if ((ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) && bases(classNameOf(n, constants)).some((c) => c === 'sr-only' || c === 'absolute')) positioned = true;
          ts.forEachChild(n, inside);
        };
        inside(box);
        if (positioned) out.push(`${file}:${sf.getLineAndCharacterOfPosition(tagOf(box).getStart(sf)).line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...new Set(out)];
}

describe('table scroll boxes clip their screen-reader-only text', () => {
  it('every table scroll box holding sr-only or absolute content is relative', () => {
    const sources = walk(SRC).map((p) => ({ file: relative(SRC, p), text: readFileSync(p, 'utf8') }));
    const constants = collectClassConstants(sources);
    assert.ok(constants.get('tableWrapClass') && constants.get('cardTable.wrap'), 'the shared wrappers are read');
    const found = sources.filter((s) => s.file.endsWith('.tsx')).flatMap((s) => unpositionedScrollBoxes(s.file, s.text, constants));
    assert.deepEqual(found, [], 'add `relative` to these scroll boxes');
  });

  const th = '<thead><tr><th><span className="sr-only">Rebuild</span></th></tr></thead>';
  const check = (src: string, extra = '') => {
    const sources = [{ file: 'x.tsx', text: extra + src }];
    return unpositionedScrollBoxes('x.tsx', extra + src, collectClassConstants(sources));
  };

  it('flags a box that is not positioned, and passes a positioned one', () => {
    assert.equal(check(`const A = () => <div className="overflow-x-auto"><table>${th}</table></div>;`).length, 1);
    assert.deepEqual(check(`const A = () => <div className="relative overflow-x-auto"><table>${th}</table></div>;`), []);
    assert.deepEqual(check('const A = () => <div className="overflow-x-auto"><table><tbody><tr><td>a</td></tr></tbody></table></div>;'), [], 'nothing positioned inside: fine either way');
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
