/**
 * "If you have Save under a section then that is the end of that page" (owner 2026-12-20), checked in the source of
 * a Next.js app. Used by apps/admin-web/test/save-ends-page.test.ts and apps/web/src/__tests__/save-ends-page.test.ts.
 *
 * - Every Save (a submit button, a button whose test id ends in -save, or one that calls save() or publish()) sits in <PageSave>, or is in the app's list
 *   of one-off forms with the reason it is not a page's Save.
 * - Nothing renders after a <PageSave>: not beside it, not beside any element around it, not beside a component that
 *   ends in one, in whatever file that component is used. Dialogs end with their own Save, so the check stops there.
 * - Inside a <PageSave> row Save is the last button: Undo, Delete or Export come before it.
 * - A <PageSave> is not repeated in a list.
 */
const { existsSync, readdirSync, readFileSync, statSync } = require('node:fs');
const { dirname, join, relative } = require('node:path');

const SAVES = new Set(['PageSave', 'SettingsPage']);
const DIALOGS = new Set(['dialog', 'EditorDialog', 'FormDialog', 'DialogContent', 'AlertDialogContent', 'Dialog']);
/** Not for a button whose test id ends in -retry (it repeats a step of a Save that went through). onClick={save}, {handlePublish}, {() => void saveAll()}, {() => void publish('draft')} */
const CALLS_SAVE = /^\{(?:\(\) => )?(?:void )?(?:handle|do)?(?:save|publish)(?:All)?(?:\([^()]*\))?\}$/i;
/** Rendered after a Save without showing anything below it: closed dialogs and screen-reader text. */
const silent = (name) => /Dialog$|^dialog$/.test(name);

function* files(dir) {
  for (const name of readdirSync(dir)) {
    if (name === '__tests__' || name === 'node_modules') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (name.endsWith('.tsx') && !/\.(test|stories)\.tsx$/.test(name)) yield path;
  }
}

/** @returns {{ violations: string[], saves: number }} */
function checkSaveEndsPage(ts, { src, oneOffForms = {} }) {
  const sources = new Map();
  for (const path of files(src)) sources.set(path, ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));

  const resolve = (from, spec) => {
    const base = spec.startsWith('@/') ? join(src, spec.slice(2)) : spec.startsWith('.') ? join(dirname(from), spec) : null;
    if (!base) return null;
    return [`${base}.tsx`, join(base, 'index.tsx'), `${base}.ts`, join(base, 'index.ts'), base].find((p) => existsSync(p) && statSync(p).isFile()) ?? null;
  };
  /** local name -> "file#exported name" */
  const imports = new Map();
  for (const [path, file] of sources) {
    const names = new Map();
    for (const st of file.statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause) continue;
      const target = resolve(path, st.moduleSpecifier.text);
      if (!target) continue;
      if (st.importClause.name) names.set(st.importClause.name.text, `${target}#default`);
      const named = st.importClause.namedBindings;
      if (named && ts.isNamedImports(named)) for (const el of named.elements) names.set(el.name.text, `${target}#${(el.propertyName ?? el.name).text}`);
    }
    imports.set(path, names);
  }

  const tagOf = (node) => (ts.isJsxElement(node) ? node.openingElement.tagName.getText() : ts.isJsxSelfClosingElement(node) ? node.tagName.getText() : null);
  const attributesOf = (node) => (ts.isJsxElement(node) ? node.openingElement.attributes : node.attributes);
  const attribute = (node, name) => {
    const found = attributesOf(node).properties.find((p) => ts.isJsxAttribute(p) && p.name.getText() === name);
    return found?.initializer?.getText() ?? '';
  };
  /** <PageSave>, <SettingsPage>, or an element marked as the page's Save row (data-save-bar) */
  const isSave = (node) => SAVES.has(tagOf(node)) || attributesOf(node).properties.some((p) => ts.isJsxAttribute(p) && p.name.getText() === 'data-save-bar');
  const at = (file, node) => `${relative(src, file.fileName)}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;

  /** The component function a node is in: its name, and whether it is the file's default export. */
  const componentOf = (node) => {
    let name = null;
    let isDefault = false;
    for (let n = node.parent; n; n = n.parent) {
      if (ts.isFunctionDeclaration(n) && n.name && /^[A-Z]/.test(n.name.text)) {
        name = n.name.text;
        isDefault = !!n.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && /^[A-Z]/.test(n.name.text)) name = n.name.text;
    }
    return name && { name, isDefault };
  };
  const defaultName = (file) => {
    for (const st of file.statements) if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression)) return st.expression.text;
    return null;
  };

  const shows = (child) => {
    if (ts.isJsxText(child)) return child.text.trim() !== '';
    if (ts.isJsxExpression(child)) {
      if (!child.expression) return false;
      if (/^[\w.]*dialog$/i.test(child.expression.getText())) return false;
      const elements = [];
      const visit = (n) => {
        if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) elements.push(n);
        else ts.forEachChild(n, visit);
      };
      visit(child.expression);
      return elements.length === 0 || elements.some(shows);
    }
    const tag = tagOf(child);
    if (!tag) return ts.isJsxFragment(child) ? child.children.some(shows) : true;
    // The Save's own outcome ("Saved." or its error) may follow it, as in test/support/save-ends-page.ts
    if (tag === 'ErrorAlert' || attribute(child, 'aria-live') || /status|alert/.test(attribute(child, 'role'))) return false;
    if (tag === 'div' && ts.isJsxElement(child)) return child.children.some(shows);
    return !silent(tag) && !/\bsr-only\b/.test(attribute(child, 'className'));
  };

  /** The `a && b` conditions a child of an element is shown under; with `node` inside it, the side of an `a ? b : c` it is on. */
  const conditions = (child, node) => {
    if (!ts.isJsxExpression(child) || !child.expression) return [];
    const unwrap = (e) => (ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e);
    const and = (e) => ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
    const split = (part) => {
      const e = unwrap(part);
      return and(e) ? [...split(e.left), ...split(e.right)] : [e.getText()];
    };
    const e = unwrap(child.expression);
    if (and(e)) return split(e.left);
    if (node && ts.isConditionalExpression(e)) {
      const inside = (branch) => node.pos >= branch.pos && node.end <= branch.end;
      if (inside(e.whenTrue)) return split(e.condition);
      if (inside(e.whenFalse)) return [`!${unwrap(e.condition).getText()}`];
    }
    return [];
  };
  /** `tab === 'a'` and `tab === 'b'`, or `x` and `!x`: the two are never on the page together. */
  const neverTogether = (a, b) =>
    a.some((x) =>
      b.some((y) => {
        if (x === `!${y}` || y === `!${x}`) return true;
        const [l, r] = [x, y].map((c) => /^(\S+) === ('[^']*')$/.exec(c));
        return !!l && !!r && l[1] === r[1] && l[2] !== r[2];
      }),
    );

  /** Two panels of the same tabs: one shows at a time */
  const otherTab = (a, b) => tagOf(a) === 'TabsContent' && tagOf(b) === 'TabsContent';

  const violations = new Set();
  /** "file#name" of components whose last thing is a Save */
  const ending = new Set();
  let saves = 0;
  /** Saves with no <PageSave> around them: fine when every place that renders their component is a dialog */
  const outside = [];

  /** Walks out from a Save: reports what shows after it, and returns the component it ends (null inside a dialog). */
  const walk = (file, node) => {
    const when = [];
    for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
      if (ts.isJsxElement(parent) || ts.isJsxFragment(parent)) {
        const children = [...parent.children];
        when.push(...conditions(child, node));
        const after = children.slice(children.indexOf(child) + 1).find((c) => shows(c) && !otherTab(child, c) && !neverTogether(when, conditions(c)));
        if (after) violations.add(`${at(file, after)} renders below the Save at ${at(file, node)}`);
        if (ts.isJsxElement(parent) && DIALOGS.has(tagOf(parent))) return null;
      }
      if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text === 'map') violations.add(`${at(file, node)} repeats a Save in a list`);
    }
    return componentOf(node);
  };
  const keysOf = (file, component) => [`${file.fileName}#${component.name}`, ...(component.isDefault || defaultName(file) === component.name ? [`${file.fileName}#default`] : [])];
  const end = (file, node) => {
    const component = walk(file, node);
    if (!component) return false;
    const before = ending.size;
    for (const key of keysOf(file, component)) ending.add(key);
    return ending.size > before;
  };
  const each = (file, visit) => {
    const go = (n) => {
      if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) visit(n);
      ts.forEachChild(n, go);
    };
    go(file);
  };

  const isButton = (n) => /^(button|Button|input)$/.test(tagOf(n));
  const saveLike = (n) => attribute(n, 'type') === '"submit"' || /-save[`"']/.test(attribute(n, 'data-testid')) || (CALLS_SAVE.test(attribute(n, 'onClick')) && !/-retry"/.test(attribute(n, 'data-testid')));

  for (const file of sources.values()) {
    const path = relative(src, file.fileName);
    each(file, (n) => {
      if (isSave(n)) {
        saves += 1;
        end(file, n);
        const row = [];
        const collect = (c) => {
          if ((ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)) && (isButton(c) || tagOf(c) === 'ConfirmButton')) row.push(c);
          else ts.forEachChild(c, collect);
        };
        ts.forEachChild(n, collect);
        const last = row.map(saveLike).lastIndexOf(true);
        if (last >= 0 && last < row.length - 1 && !Object.keys(oneOffForms).some((prefix) => path.startsWith(prefix))) violations.add(`${at(file, row[last + 1])} comes after Save in its row`);
        return;
      }
      if (!isButton(n) || !saveLike(n)) return;
      for (let p = n.parent; p; p = p.parent) if (ts.isJsxElement(p) && (isSave(p) || DIALOGS.has(tagOf(p)))) return;
      if (Object.keys(oneOffForms).some((prefix) => path.startsWith(prefix))) return;
      const component = componentOf(n);
      outside.push({ where: at(file, n), keys: component ? keysOf(file, component) : [] });
    });
  }

  // A component that ends in a Save ends the place that renders it too
  for (let grew = true; grew; ) {
    grew = false;
    for (const [path, file] of sources) {
      each(file, (n) => {
        const tag = tagOf(n);
        const target = imports.get(path).get(tag) ?? `${path}#${tag}`;
        if (ending.has(target) && !SAVES.has(tag) && end(file, n)) grew = true;
      });
    }
  }

  // Where each component is rendered: in a dialog (its Save ends the dialog) or on a page
  const onPage = new Set();
  const inDialog = new Set();
  const uses = [];
  for (const [path, file] of sources) {
    each(file, (n) => {
      const tag = tagOf(n);
      const key = imports.get(path).get(tag) ?? `${path}#${tag}`;
      let dialog = false;
      for (let p = n.parent; p; p = p.parent) if (ts.isJsxElement(p) && DIALOGS.has(tagOf(p))) dialog = true;
      const component = componentOf(n);
      uses.push({ key, dialog, by: component ? keysOf(file, component) : [] });
    });
  }
  for (const use of uses) if (use.dialog) inDialog.add(use.key);
  for (const use of uses) if (!use.dialog && !use.by.some((k) => inDialog.has(k))) onPage.add(use.key);
  for (const { where, keys } of outside) if (!keys.some((k) => inDialog.has(k)) || keys.some((k) => onPage.has(k))) violations.add(`${where} has a Save outside <PageSave>`);

  return { violations: [...violations].sort(), saves };
}

module.exports = { checkSaveEndsPage };
