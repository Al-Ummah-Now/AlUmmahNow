/**
 * Finds what a module remembers between calls: a top-level variable (or static field) that a function changes,
 * or an empty Map, Set or WeakMap. In a Worker it outlives a request and is shared by every tenant, so it must
 * be made by `perTenant` or `tenantMap` (packages/shared-types/src/per-tenant.ts), or say why sharing is right:
 *
 *   // tenant-safe: compiled patterns, the same for every brand
 *   const patterns = new Map<string, RegExp>();
 *
 * `tenant-safe file:` covers a whole file, such as one that only runs in a browser, where a page is one
 * brand's. A 'use client' module needs no comment for that.
 */
import ts from 'typescript';

const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet']);
const CHANGES = new Set(['set', 'add', 'delete', 'clear', 'push', 'unshift', 'splice', 'pop', 'shift', 'sort', 'reverse', 'fill', 'copyWithin']);
const PER_TENANT = new Set(['perTenant', 'tenantMap']);
const SAFE = /tenant-safe: \S/;
const SAFE_FILE = /^(?:\/\/| \*|\/\*\*?) ?tenant-safe file: \S/m;
const BROWSER = /^['"]use client['"]/m;

const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node;

/** `a` of `a.b[c].d`. */
function rootName(node: ts.Expression): string | null {
  const bare = unwrap(node);
  if (ts.isIdentifier(bare)) return bare.text;
  return ts.isPropertyAccessExpression(bare) || ts.isElementAccessExpression(bare) ? rootName(bare.expression) : null;
}

/** Names a node assigns to, or changes in place. */
function changed(node: ts.Node): string[] {
  const targets: ts.Expression[] = [];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
    const left = unwrap(node.left);
    if (ts.isArrayLiteralExpression(left)) targets.push(...left.elements);
    else if (ts.isObjectLiteralExpression(left)) targets.push(...left.properties.flatMap((p) => (ts.isPropertyAssignment(p) ? [p.initializer] : ts.isShorthandPropertyAssignment(p) ? [p.name] : [])));
    // A shared pattern's position, set before each use
    else if (!(ts.isPropertyAccessExpression(left) && left.name.text === 'lastIndex')) targets.push(left);
  } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
    targets.push(node.operand);
  } else if (ts.isDeleteExpression(node)) targets.push(node.expression);
  else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && CHANGES.has(node.expression.name.text)) targets.push(node.expression.expression);
  return targets.map(rootName).filter((name): name is string => name !== null);
}

/** Names a function has of its own, which hide the module's. */
function ownNames(fn: ts.SignatureDeclaration): Set<string> {
  const names = new Set<string>();
  const bind = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else for (const element of name.elements) if (ts.isBindingElement(element)) bind(element.name);
  };
  fn.parameters.forEach((p) => bind(p.name));
  const walk = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) bind(node.name);
    if (!ts.isFunctionLike(node)) ts.forEachChild(node, walk);
  };
  const body = (fn as ts.FunctionLikeDeclaration).body;
  if (body) walk(body);
  return names;
}

export interface ModuleState {
  name: string;
  line: number;
  /** Its `tenant-safe:` comment has a reason. */
  safe: boolean;
}

export function moduleState(file: string, text: string): ModuleState[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  if (SAFE_FILE.test(text) || BROWSER.test(text)) return [];
  const changedInside = new Set<string>();
  /** Named by a top-level statement after its own: a table filled while the module loads. */
  const filledAtLoad = new Set<string>();
  const visit = (node: ts.Node, hidden: ReadonlySet<string>, inside: boolean): void => {
    if (inside) for (const name of changed(node)) if (!hidden.has(name)) changedInside.add(name);
    if (!inside && ts.isIdentifier(node) && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) filledAtLoad.add(node.text);
    const fn = ts.isFunctionLike(node);
    const next = fn ? new Set([...hidden, ...ownNames(node)]) : hidden;
    ts.forEachChild(node, (child) => visit(child, next, inside || fn));
  };
  visit(source, new Set(), false);

  const found: ModuleState[] = [];
  const note = (name: string, node: ts.Node): void => {
    const comments = [...(ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []), ...(ts.getTrailingCommentRanges(text, node.getEnd()) ?? [])];
    found.push({ name, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, safe: comments.some((c) => SAFE.test(text.slice(c.pos, c.end))) });
  };
  const empty = (init: ts.Expression | undefined): boolean => {
    const bare = init && unwrap(init);
    return !!bare && ts.isNewExpression(bare) && ts.isIdentifier(bare.expression) && COLLECTIONS.has(bare.expression.text) && !bare.arguments?.length;
  };
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      if (statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) continue;
      for (const { name, type, initializer } of statement.declarationList.declarations) {
        const init = initializer && unwrap(initializer);
        if (init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && PER_TENANT.has(init.expression.text)) continue;
        const names = ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((e) => (ts.isBindingElement(e) && ts.isIdentifier(e.name) ? [e.name.text] : []));
        const readonly = !!type && /^Readonly/.test(type.getText());
        for (const each of names) if (changedInside.has(each) || (empty(initializer) && !readonly && !filledAtLoad.has(each))) note(each, statement);
      }
    } else if (ts.isClassDeclaration(statement)) {
      for (const member of statement.members) {
        if (!ts.isPropertyDeclaration(member) || !member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) continue;
        const name = `${statement.name?.text}.${member.name.getText()}`;
        const readonly = member.modifiers.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword);
        if (!readonly || empty(member.initializer)) note(name, member);
      }
    }
  }
  return found;
}

/**
 * Env names read while the module loads: before any request, so always Al Ummah Now's value. A `NEXT_PUBLIC_`
 * name is put in at build time wherever it is read, so it is not counted.
 */
export function loadTimeEnv(file: string, text: string): string[] {
  if (!text.includes('process.env') || BROWSER.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    const key = ts.isPropertyAccessExpression(node) ? node.name.text : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : null;
    if (key && !key.startsWith('NEXT_PUBLIC_') && (node as ts.PropertyAccessExpression).expression.getText() === 'process.env') names.push(key);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

/** The Cache API: `caches.default`, `caches.open(…)`, or reached through globalThis. */
const CACHE_API = /\bcaches\??\.(?:default|open)\b|\bcaches\?: |\bcaches as /;

/** Whether the file's Cache API keys are kept apart by tenant: `tenantCacheKey`, or a `tenant-safe cache:` reason. */
export const cacheKeysApart = (text: string): boolean => !CACHE_API.test(text) || /\btenantCacheKey\(/.test(text) || /tenant-safe cache: \S/.test(text);
