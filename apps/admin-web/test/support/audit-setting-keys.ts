/**
 * Every key admin-api writes to the settings log (site_settings_log), read from its code with the
 * TypeScript checker: the second value of each insert, followed back through constants, templates,
 * helpers and the callers of the function that writes it. A part only known when it runs (an id) is `*`.
 */
import ts from 'typescript';
import { adminApiFiles, adminApiProgram, placeOf } from './audit-detail-names';

const INSERT = /INSERT INTO site_settings_log\b/;
/** The key when it is written in the SQL itself: `VALUES (?, 'qaf:sources', …`. */
const KEY_IN_SQL = /INSERT INTO site_settings_log\b[\s\S]*?VALUES\s*\(\s*\?\s*,\s*'([^']+)'/;

export interface AuditSettingKeys {
  /** Key → where it is written. */
  keys: Map<string, string>;
  /** Where a key could not be followed. */
  unknown: string[];
}

export function auditSettingKeys(): AuditSettingKeys {
  const program = adminApiProgram();
  const checker = program.getTypeChecker();
  const files = adminApiFiles(program);
  const keys = new Map<string, string>();
  const unknown = new Set<string>();
  const lost = (node: ts.Node): string[] => {
    unknown.add(`${placeOf(node)} ${node.getText().replace(/\s+/g, ' ').slice(0, 80)}`);
    return [];
  };

  /** The text of a type that is one text, or one of a few. */
  const literals = (type: ts.Type): string[] | null => {
    if (type.isStringLiteral()) return [type.value];
    return type.isUnion() && type.types.every((t) => t.isStringLiteral()) ? type.types.map((t) => (t as ts.StringLiteralType).value) : null;
  };
  const declarationOf = (node: ts.Node): ts.Declaration | undefined => {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.valueDeclaration;
  };
  const functionOf = (callee: ts.Expression): ts.FunctionLikeDeclaration | undefined => {
    const d = declarationOf(callee);
    if (d && ts.isFunctionDeclaration(d)) return d;
    return d && ts.isVariableDeclaration(d) && d.initializer && ts.isArrowFunction(d.initializer) ? d.initializer : undefined;
  };
  /** What callers in the same file hand to a function's parameter. */
  const handed = (parameter: ts.ParameterDeclaration): ts.Expression[] => {
    const fn = parameter.parent;
    const at = fn.parameters.indexOf(parameter);
    // `rows.map((row) => …)`: one of the rows
    if (ts.isArrowFunction(fn) && ts.isCallExpression(fn.parent) && ts.isPropertyAccessExpression(fn.parent.expression)) return at === 0 ? [fn.parent.expression.expression] : [];
    const out: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && functionOf(node.expression) === fn && node.arguments[at]) out.push(node.arguments[at]!);
      ts.forEachChild(node, visit);
    };
    visit(parameter.getSourceFile());
    return out;
  };
  const all = (nodes: readonly ts.Expression[], field: string | null, seen: ReadonlySet<ts.Node>): string[] => nodes.flatMap((n) => textsOf(n, field, seen));

  /** What a name stands for: a parameter's values (`({ key }) =>` too), or what a variable is given. */
  const declared = (d: ts.Declaration | undefined, field: string | null, node: ts.Node, seen: ReadonlySet<ts.Node>): string[] => {
    if (d && ts.isBindingElement(d) && ts.isParameter(d.parent.parent) && !field) {
      const values = handed(d.parent.parent);
      return values.length ? all(values, (d.propertyName ?? d.name).getText(), seen) : lost(node);
    }
    if (d && ts.isParameter(d)) {
      const values = handed(d);
      return values.length ? all(values, field, seen) : lost(node);
    }
    if (!d || !ts.isVariableDeclaration(d)) return lost(node);
    if (d.initializer) return textsOf(d.initializer, field, seen);
    // `let rows; if (…) rows = …; else rows = …;`
    const given: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && declarationOf(n.left) === d) given.push(n.right);
      ts.forEachChild(n, visit);
    };
    visit(d.getSourceFile());
    return given.length ? all(given, field, seen) : lost(node);
  };

  /** The keys an expression can be; a list gives those of its items, and `field` is read from its objects. */
  const textsOf = (node: ts.Expression, field: string | null, before: ReadonlySet<ts.Node>): string[] => {
    if (before.has(node)) return [];
    const seen = new Set(before).add(node);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return textsOf(node.expression, field, seen);
    if (ts.isConditionalExpression(node)) return all([node.whenTrue, node.whenFalse], field, seen);
    if (ts.isArrayLiteralExpression(node)) return all(node.elements, field, seen);
    if (ts.isObjectLiteralExpression(node) && field) {
      const p = node.properties.find((x) => x.name?.getText() === field);
      if (p && ts.isShorthandPropertyAssignment(p)) return declared(checker.getShorthandAssignmentValueSymbol(p)?.valueDeclaration, null, node, seen);
      return p && ts.isPropertyAssignment(p) ? textsOf(p.initializer, null, seen) : lost(node);
    }
    if (!field) {
      const known = literals(checker.getTypeAtLocation(node));
      if (known) return known;
    }
    if (ts.isTemplateExpression(node)) {
      return node.templateSpans.reduce<string[]>((starts, span) => {
        const parts = literals(checker.getTypeAtLocation(span.expression)) ?? ['*'];
        return starts.flatMap((s) => parts.map((p) => s + p + span.literal.text));
      }, [node.head.text]);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const fn = ts.isPropertyAccessExpression(callee) && /^(map|flatMap)$/.test(callee.name.text) ? node.arguments[0] : functionOf(callee);
      return fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body) ? textsOf(fn.body, field, seen) : lost(node);
    }
    if (ts.isPropertyAccessExpression(node) && !field) return textsOf(node.expression, node.name.text, seen);
    if (ts.isIdentifier(node)) return declared(declarationOf(node), field, node, seen);
    return lost(node);
  };

  for (const file of files) {
    if (!INSERT.test(file.text)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'bind' && INSERT.test(node.expression.getText())) {
        const written = KEY_IN_SQL.exec(node.expression.getText())?.[1];
        const found = written ? [written] : node.arguments[1] ? textsOf(node.arguments[1], null, new Set()) : lost(node);
        for (const key of found) if (!keys.has(key)) keys.set(key, placeOf(node.arguments[1] ?? node));
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { keys, unknown: [...unknown] };
}
