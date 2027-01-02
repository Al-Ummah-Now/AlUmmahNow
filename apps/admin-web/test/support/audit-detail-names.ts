/**
 * Every detail name the audit log can show, read from the code that writes the log (admin-api) with
 * the TypeScript checker, so a detail added there is found without being listed anywhere:
 *  1. what is assigned to `details`, `previous`, `metadata`, `oldValue` or `newValue`;
 *  2. the values handed to a file's own audit helper;
 *  3. what is written straight into one of the two log tables.
 * Where a whole settings document or a request's body is passed on, its fields are only known from its
 * type: such a file is listed in PASSED_ON with the types it passes on.
 */
import { join, relative, sep } from 'node:path';
import ts from 'typescript';

const ROOT = join(__dirname, '../../../..');
const API = join(ROOT, 'apps/admin-api');
const SRC = join(API, 'src');

/** A document that is passed on whole: `<file>#<type or zod schema>`, and the fields when only some are. */
export type Shape = string | readonly [string, readonly string[]];

const LOG_INSERT = /INTO (site_settings_log|admin_audit_log)\b/;
const WRITES_LOG = /\b(writeAudit|writeTrashAudit|setAuditPrevious)\b|INTO (site_settings_log|admin_audit_log)\b|\baudit\b[^;]*from '[^']*\/authModeration'/;
const VALUES = new Set(['details', 'previous', 'metadata', 'oldValue', 'newValue']);
const HELPERS = new Set(['audit', 'audited', 'auditedSource', 'record', 'writeRow']);
/** The whole entry (its own `details` and `previous` are read by rule 1), or the actor. */
const isEntry = (names: string[]) => names.includes('targetType') || (names.includes('kind') && names.includes('action')) || names.includes('newValue') || names.includes('getTime');

export interface AuditDetailNames {
  /** Detail name → where it is written, e.g. `routers/sites.router.ts:195`. */
  names: Map<string, string[]>;
  /** File → its values whose fields the checker cannot see. */
  passedOn: Map<string, string[]>;
}

/** admin-api as the TypeScript checker reads it, with any other files asked for. */
export function adminApiProgram(files: readonly string[] = []): ts.Program {
  const config = ts.getParsedCommandLineOfConfigFile(join(API, 'tsconfig.json'), { noEmit: true, skipLibCheck: true }, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(String(d.messageText)); } })!;
  // The packages by their source, so the result is the same whether or not they are built
  const paths = Object.fromEntries(['shared-types', 'tenancy'].map((p) => [`@al-ummah/${p}`, [join(ROOT, 'packages', p, 'src/index.ts')]]));
  return ts.createProgram([...new Set([...config.fileNames, ...files])], { ...config.options, paths: { ...config.options.paths, ...paths } });
}

/** admin-api's own files (no tests). */
export const adminApiFiles = (program: ts.Program) =>
  program.getSourceFiles().filter((f) => !f.isDeclarationFile && f.fileName.split(sep).join('/').startsWith(`${SRC.split(sep).join('/')}/`) && !/\.test\.ts$|__tests__/.test(f.fileName));

/** Where a node is, e.g. `routers/sites.router.ts:195`. */
export const placeOf = (node: ts.Node) =>
  `${relative(SRC, node.getSourceFile().fileName).split(sep).join('/')}:${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1}`;

export function auditDetailNames(shapes: readonly Shape[]): AuditDetailNames {
  const shapeFile = (s: Shape) => join(ROOT, (typeof s === 'string' ? s : s[0]).split('#')[0]!);
  const program = adminApiProgram(shapes.map(shapeFile));
  const checker = program.getTypeChecker();
  const names = new Map<string, string[]>();
  const passedOn = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key) ?? [];
    if (!list.includes(value)) list.push(value);
    map.set(key, list);
  };
  const place = (node: ts.Node) => placeOf(node).replace(/:\d+$/, '');

  /** What the file hands on from its caller (read where the caller is) or reads back from the log. */
  const fromElsewhere = (node: ts.Node): boolean => {
    if (/old_value|new_value|value\??\.details|details_json/.test(node.getText())) return true;
    let root = node;
    while (ts.isPropertyAccessExpression(root) || ts.isNonNullExpression(root)) root = root.expression;
    if (ts.isBinaryExpression(root)) return fromElsewhere(root.left);
    const symbol = ts.isShorthandPropertyAssignment(root) ? checker.getShorthandAssignmentValueSymbol(root) : ts.isIdentifier(root) ? checker.getSymbolAtLocation(root) : undefined;
    return !!symbol?.valueDeclaration && ts.isParameter(symbol.valueDeclaration);
  };

  /** The fields of a value shown as details; text, numbers and lists have none (they show as "Value"). */
  const read = (type: ts.Type, node: ts.Node): void => {
    if (type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Void | ts.TypeFlags.Never)) return;
    if (type.isUnion()) return type.types.forEach((t) => read(t, node));
    if (checker.isArrayType(type)) return;
    const fields = type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection) ? checker.getPropertiesOfType(type) : [];
    const empty = ts.isObjectLiteralExpression(node) && !node.properties.length;
    if ((type.getStringIndexType() || (!fields.length && !empty)) && !fromElsewhere(node)) push(passedOn, place(node), node.getText().replace(/\s+/g, ' ').slice(0, 100));
    for (const f of fields) push(names, f.name, placeOf(node));
  };
  /** Metadata of something else (a stored file, a KV key): the log's is beside what the row is about. */
  const elsewhere = (node: ts.PropertyAssignment) => node.name.getText() === 'metadata' && !node.parent.properties.some((p) => p.name?.getText() === 'targetType');
  /** The parts of an expression: `a ?? b`, `a ? b : c` and `x as T` show what is inside them. */
  const readValue = (node: ts.Expression): void => {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return readValue(node.expression);
    if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse].forEach(readValue);
    if (ts.isObjectLiteralExpression(node)) {
      for (const p of node.properties) {
        if (ts.isSpreadAssignment(p)) readValue(p.expression);
        else push(names, p.name.getText().replace(/^['"]|['"]$/g, ''), placeOf(p));
      }
      return;
    }
    read(checker.getTypeAtLocation(node), node);
  };
  /** A settings row `{ action, details }` shows its details; any other one shows itself. */
  const readRow = (node: ts.Expression) => {
    if (ts.isObjectLiteralExpression(node) && node.properties.some((p) => p.name?.getText() === 'details')) return;
    if (checker.getTypeAtLocation(node).getProperty('details')) return;
    readValue(node);
  };

  for (const file of adminApiFiles(program)) {
    if (!WRITES_LOG.test(file.text)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && VALUES.has(node.name.getText()) && !elsewhere(node)) readRow(node.initializer);
      else if (ts.isShorthandPropertyAssignment(node) && VALUES.has(node.name.text)) read(checker.getTypeOfSymbolAtLocation(checker.getShorthandAssignmentValueSymbol(node)!, node), node);
      else if (ts.isCallExpression(node)) {
        const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText();
        // A zod schema has a `record` of its own
        if (HELPERS.has(callee) && !node.expression.getText().startsWith('z.')) {
          for (const arg of node.arguments) {
            // What the change says it replaced: `(r) => ({ status: r.previous.status })`
            if (ts.isArrowFunction(arg) && ts.isParenthesizedExpression(arg.body)) {
              readValue(arg.body);
              continue;
            }
            const type = checker.getTypeAtLocation(arg);
            const fields = checker.getPropertiesOfType(type).map((p) => p.name);
            const other = ts.isFunctionLike(arg) || ts.isArrayLiteralExpression(arg) || /^(c|db|env|row|ref|actor|stored|id|[A-Z_]+|\w+(\.\w+)+)$/.test(arg.getText()) || type.getCallSignatures().length || isEntry(fields);
            if (!other) readValue(arg);
          }
        }
        if (callee === 'bind' && LOG_INSERT.test(node.expression.getText())) {
          const stringified = (n: ts.Node): void => {
            if (ts.isCallExpression(n) && n.expression.getText() === 'JSON.stringify') readRow(n.arguments[0]!);
            else ts.forEachChild(n, stringified);
          };
          node.arguments.forEach(stringified);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  for (const shape of shapes) {
    const [ref, only] = typeof shape === 'string' ? [shape, null] : shape;
    const name = ref.split('#')[1]!;
    let found: ts.Type | undefined;
    const find = (node: ts.Node): void => {
      if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isVariableDeclaration(node)) && node.name.getText() === name) {
        const type = checker.getTypeAtLocation(node.name);
        const zod = ts.isVariableDeclaration(node) ? type.getProperty('shape') : undefined;
        found = zod ? checker.getTypeOfSymbolAtLocation(zod, node) : type;
      }
      ts.forEachChild(node, find);
    };
    find(program.getSourceFile(shapeFile(shape))!);
    const fields = found ? checker.getPropertiesOfType(found).map((p) => p.name) : [];
    if (!fields.length) throw new Error(`${ref}: no such type, or it has no fields`);
    for (const f of only ?? fields) {
      if (!fields.includes(f)) throw new Error(`${ref} has no field ${f}`);
      push(names, f, ref);
    }
  }
  return { names, passedOn };
}
