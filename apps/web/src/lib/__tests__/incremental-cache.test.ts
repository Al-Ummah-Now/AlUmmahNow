/** @jest-environment node */
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';

function named(name: ts.PropertyName | undefined, text: string): boolean {
  return !!name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === text;
}

/**
 * Inspect `open-next.config.ts` via the TypeScript AST without importing it, so adding an ESM
 * cache adapter subpath (such as `@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache`)
 * never crashes Jest's CommonJS loader.
 */
function hasConfiguredIncrementalCache(configSource: string): boolean {
  const sf = ts.createSourceFile('open-next.config.ts', configSource, ts.ScriptTarget.Latest);
  let configured = false;

  function visit(node: ts.Node): void {
    if (configured) return;
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'defineCloudflareConfig' &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      const prop = node.arguments[0].properties.find(
        (p): p is ts.PropertyAssignment | ts.ShorthandPropertyAssignment =>
          (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && named(p.name, 'incrementalCache'),
      );
      if (!prop) return;
      if (ts.isShorthandPropertyAssignment(prop)) {
        configured = true;
        return;
      }
      const init = prop.initializer;
      const isDisabled =
        (ts.isIdentifier(init) && init.text === 'undefined') ||
        (ts.isStringLiteralLike(init) && init.text === 'dummy');
      configured = !isDisabled;
      return;
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return configured;
}

const configPath = resolve(__dirname, '../../../open-next.config.ts');
const testWithoutCache = hasConfiguredIncrementalCache(readFileSync(configPath, 'utf8')) ? it.skip : it;

function usesRevalidation(node: ts.Node): true | undefined {
  if (
    ts.isPropertyAssignment(node) &&
    named(node.name, 'next') &&
    ts.isObjectLiteralExpression(node.initializer) &&
    node.initializer.properties.some((prop) => named(prop.name, 'revalidate'))
  ) {
    return true;
  }

  if (
    ts.isVariableStatement(node) &&
    node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
    (node.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
    node.declarationList.declarations.some((decl) => ts.isIdentifier(decl.name) && decl.name.text === 'revalidate')
  ) {
    return true;
  }

  return ts.forEachChild(node, usesRevalidation);
}

it('detects whether open-next.config.ts configures an incremental cache without importing adapters', () => {
  expect(hasConfiguredIncrementalCache('export default defineCloudflareConfig({});')).toBe(false);
  expect(hasConfiguredIncrementalCache("export default defineCloudflareConfig({ incrementalCache: 'dummy' });")).toBe(false);
  expect(hasConfiguredIncrementalCache('export default defineCloudflareConfig({ incrementalCache: undefined });')).toBe(false);
  expect(
    hasConfiguredIncrementalCache(
      "import r2IncrementalCache from '@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache';\nexport default defineCloudflareConfig({ incrementalCache: r2IncrementalCache });",
    ),
  ).toBe(true);
});

testWithoutCache('fetch and route revalidation require a shared incremental cache in open-next.config.ts', () => {
  const src = resolve(__dirname, '../..');
  const files = ts.sys.readDirectory(
    src,
    ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'],
    ['**/__tests__/**', '**/*.test.*', '**/*.spec.*'],
  );
  const offenders = files.filter((file) => {
    const code = readFileSync(file, 'utf8');
    return code.includes('revalidate') && usesRevalidation(ts.createSourceFile(file, code, ts.ScriptTarget.Latest));
  });
  expect(offenders.map((file) => relative(src, file))).toEqual([]);
});
