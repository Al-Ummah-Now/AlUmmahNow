/**
 * Reads admin-web's source for the settings-search test: every form control in it, whether the search covers it, and
 * every place a setting is marked (`data-setting`, or a `setting` prop a field component passes on to it).
 * It reads the syntax tree, so a mark counts for a control only when it is on the control or around it.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

/** What an admin changes a setting with. `button` counts only as a switch (role="switch"). */
const CONTROLS = new Set(['input', 'select', 'textarea', 'NumberField', 'Select', 'Switch', 'FeatureSwitch', 'SecretInput', 'SecretTextarea', 'LocalizedFieldPair', 'DateField', 'DateTimeField', 'EmailLanguageChoice', 'Autocomplete']);
const MARKS = new Set(['data-setting', 'setting']);

export interface SourceControl {
  file: string;
  line: number;
  tag: string;
  /** The mark around it, null without one */
  setting: string | null;
  /** The line of that mark: controls with the same one share a single search result */
  markLine: number | null;
  /** Why it is not a setting (data-setting-exempt around it), null when it does not say */
  exempt: string | null;
}

export interface SettingMark {
  file: string;
  line: number;
  /** The names it can take: `rate-limits.*` for a template with one gap */
  pattern: string;
}

export function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

const parse = (file: string) => ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** The strings an expression can be, with `*` for a part only known at run time; none for a plain variable. */
function patternsOf(node: ts.Node | undefined): string[] {
  if (!node) return [];
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node)) return [node.head.text + node.templateSpans.map((s) => `*${s.literal.text}`).join('')];
  if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node)) return patternsOf(node.expression);
  if (ts.isConditionalExpression(node)) return [...patternsOf(node.whenTrue), ...patternsOf(node.whenFalse)];
  return [];
}

function attribute(tag: ts.JsxOpeningLikeElement, names: ReadonlySet<string>): ts.JsxAttribute | undefined {
  return tag.attributes.properties.find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && names.has(a.name.getText()));
}

const textOf = (a: ts.JsxAttribute | undefined) => (a ? (patternsOf(a.initializer)[0] ?? a.initializer?.getText() ?? '') : null);

function isControl(tag: ts.JsxOpeningLikeElement): boolean {
  const name = tag.tagName.getText();
  if (textOf(attribute(tag, new Set(['type']))) === 'hidden') return false;
  if (name === 'button') return textOf(attribute(tag, new Set(['role']))) === 'switch';
  return CONTROLS.has(name);
}

export function readSource(root: string, files: readonly string[]): { controls: SourceControl[]; marks: SettingMark[] } {
  const controls: SourceControl[] = [];
  const marks: SettingMark[] = [];
  for (const path of files) {
    if (!path.endsWith('.tsx')) continue;
    const source = parse(path);
    const file = relative(root, path);
    const lineOf = (n: ts.Node) => source.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    const visit = (node: ts.Node, setting: string | null, markLine: number | null, exempt: string | null) => {
      const tag = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null;
      if (tag) {
        const mark = attribute(tag, MARKS);
        if (mark) {
          setting = textOf(mark);
          markLine = lineOf(tag);
          for (const pattern of patternsOf(mark.initializer)) marks.push({ file, line: lineOf(tag), pattern });
        }
        const why = attribute(tag, new Set(['data-setting-exempt']));
        if (why) exempt = textOf(why);
        if (isControl(tag)) controls.push({ file, line: lineOf(tag), tag: tag.tagName.getText(), setting, markLine, exempt });
      }
      ts.forEachChild(node, (child) => visit(child, setting, markLine, exempt));
    };
    visit(source, null, null, null);
  }
  return { controls, marks };
}

/** Every source file a page loads, following its imports (`@/…` and relative ones). */
export function reachable(entry: string, src: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  for (const { fileName } of ts.preProcessFile(readFileSync(entry, 'utf8'), true, true).importedFiles) {
    const base = fileName.startsWith('@/') ? join(src, fileName.slice(2)) : fileName.startsWith('.') ? resolve(dirname(entry), fileName) : null;
    if (!base) continue;
    const found = [base, `${base}.tsx`, `${base}.ts`, join(base, 'index.ts'), join(base, 'index.tsx')].find((p) => existsSync(p) && statSync(p).isFile());
    if (found) reachable(found, src, seen);
  }
  return seen;
}
