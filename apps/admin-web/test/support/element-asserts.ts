/**
 * Finds node:assert comparisons that are given a page element (see elements.ts for what a failing one does). It reads
 * the source only: an element is what the DOM's own lookups answer, a name or a function of the same file that holds
 * or returns one, or something typed as one.
 */
import ts from 'typescript';

const COMPARES = new Set([
  'equal', 'notEqual', 'strictEqual', 'notStrictEqual', 'deepEqual', 'notDeepEqual', 'deepStrictEqual', 'notDeepStrictEqual', 'partialDeepStrictEqual',
]);
const LOOKUPS = new Set(['q', 'querySelector', 'getElementById', 'closest']);
const LISTS = new Set(['querySelectorAll', 'getElementsByTagName', 'getElementsByClassName', 'getElementsByName']);
const LINKS = new Set([
  'activeElement', 'documentElement', 'parentElement', 'firstElementChild', 'lastElementChild', 'nextElementSibling', 'previousElementSibling', 'offsetParent',
]);
const ELEMENT_TYPE = /^(Element|(HTML|SVG)\w*Element)$/;

type Declared = ts.VariableDeclaration | ts.ParameterDeclaration | ts.FunctionDeclaration;
type Fn = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration;

const isFn = (node: ts.Node | undefined): node is Fn =>
  !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node));

function isElementType(type: ts.TypeNode | undefined): boolean {
  if (!type) return false;
  if (ts.isUnionTypeNode(type)) return type.types.some(isElementType);
  return ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && ELEMENT_TYPE.test(type.typeName.text);
}

/** What `name` means at `from`: the closest declaration around it */
function declarationOf(name: string, from: ts.Node): Declared | undefined {
  const named = (node: { name?: ts.Node }) => !!node.name && ts.isIdentifier(node.name) && node.name.text === name;
  for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
    const lists: ts.VariableDeclarationList[] = [];
    if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
      for (const statement of scope.statements) {
        if (ts.isFunctionDeclaration(statement) && named(statement)) return statement;
        if (ts.isVariableStatement(statement)) lists.push(statement.declarationList);
      }
    } else if (ts.isForOfStatement(scope) || ts.isForStatement(scope)) {
      if (scope.initializer && ts.isVariableDeclarationList(scope.initializer)) lists.push(scope.initializer);
    } else if (isFn(scope)) {
      const parameter = scope.parameters.find(named);
      if (parameter) return parameter;
    }
    for (const list of lists) {
      const found = list.declarations.find(named);
      if (found) return found;
    }
  }
  return undefined;
}

/** The functions of the file that go by `name`: a const, a function, or a member of an object */
function functionsNamed(name: string, file: ts.SourceFile): Fn[] {
  const found: Fn[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && ts.isIdentifier(node.name) && node.name.text === name && isFn(node.initializer)) found.push(node.initializer);
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name) && node.name.text === name) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

export function elementAsserts(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  /** What is being looked at, so that a function that calls itself ends */
  const open = new Set<ts.Node>();
  const once = (node: ts.Node, look: () => boolean): boolean => {
    if (open.has(node)) return false;
    open.add(node);
    const answer = look();
    open.delete(node);
    return answer;
  };

  const returns = (fn: Fn, is: (e: ts.Expression) => boolean): boolean =>
    once(fn, () => {
      if (is === isElement && isElementType(fn.type)) return true;
      if (!fn.body) return false;
      if (!ts.isBlock(fn.body)) return is(fn.body);
      let found = false;
      const visit = (node: ts.Node) => {
        if (isFn(node)) return;
        if (ts.isReturnStatement(node) && node.expression && is(node.expression)) found = true;
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(fn.body, visit);
      return found;
    });

  /** An expression inside brackets, `!`, `as` or await; a type it is given that way counts too */
  const unwrap = (e: ts.Expression): { e: ts.Expression; typed: boolean } => {
    let typed = false;
    while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isAwaitExpression(e)) {
      if (ts.isAsExpression(e)) typed ||= isElementType(e.type);
      e = e.expression;
    }
    return { e, typed };
  };

  const isDocument = (e: ts.Expression): boolean =>
    (ts.isIdentifier(e) && e.text === 'document') || (ts.isPropertyAccessExpression(e) && e.name.text === 'document');

  function isElement(expression: ts.Expression): boolean {
    const { e, typed } = unwrap(expression);
    if (typed) return true;
    if (ts.isConditionalExpression(e)) return isElement(e.whenTrue) || isElement(e.whenFalse);
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return isElement(e.right);
      return (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) && (isElement(e.left) || isElement(e.right));
    }
    if (ts.isIdentifier(e)) {
      const declared = declarationOf(e.text, e);
      if (!declared || ts.isFunctionDeclaration(declared)) return false;
      if (isElementType(declared.type)) return true;
      const loop = declared.parent.parent;
      if (ts.isForOfStatement(loop)) return isList(loop.expression);
      return !!declared.initializer && once(declared, () => isElement(declared.initializer!));
    }
    if (ts.isElementAccessExpression(e)) return isList(e.expression);
    if (ts.isPropertyAccessExpression(e)) {
      if (LINKS.has(e.name.text)) return true;
      return (e.name.text === 'body' && isDocument(e.expression)) || (e.name.text === 'form' && isElement(e.expression));
    }
    if (!ts.isCallExpression(e)) return false;
    if (ts.isIdentifier(e.expression)) {
      const declared = declarationOf(e.expression.text, e);
      const fn = declared && !ts.isFunctionDeclaration(declared) ? declared.initializer : declared;
      return isFn(fn) ? returns(fn, isElement) : LOOKUPS.has(e.expression.text);
    }
    if (!ts.isPropertyAccessExpression(e.expression)) return false;
    const { name, expression: on } = e.expression;
    if (LOOKUPS.has(name.text) || (name.text === 'createElement' && isDocument(on))) return true;
    if (name.text === 'at' || name.text === 'find') return isList(on);
    const fns = functionsNamed(name.text, file);
    return fns.length > 0 && fns.every((fn) => returns(fn, isElement));
  }

  /** Several elements: a NodeList, or an array made of elements */
  function isList(expression: ts.Expression): boolean {
    const { e } = unwrap(expression);
    if (ts.isArrayLiteralExpression(e)) return e.elements.some((item) => (ts.isSpreadElement(item) ? isList(item.expression) : isElement(item)));
    if (ts.isIdentifier(e)) {
      const declared = declarationOf(e.text, e);
      return !!declared && ts.isVariableDeclaration(declared) && !!declared.initializer && once(declared, () => isList(declared.initializer!));
    }
    if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression)) return false;
    const { name, expression: on } = e.expression;
    if (LISTS.has(name.text)) return true;
    if (name.text === 'from') return e.arguments.length === 1 && isList(e.arguments[0]!);
    return (name.text === 'filter' || name.text === 'slice') && isList(on);
  }

  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && COMPARES.has(node.expression.name.text)) {
      const on = node.expression.expression;
      const isAssert = ts.isIdentifier(on) ? on.text === 'assert' : ts.isPropertyAccessExpression(on) && on.getText(file) === 'assert.strict';
      if (isAssert && node.arguments.slice(0, 2).some((a) => isElement(a) || isList(a))) {
        found.push(`${fileName}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1} ${node.getText(file).replace(/\s+/g, ' ').slice(0, 120)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}
