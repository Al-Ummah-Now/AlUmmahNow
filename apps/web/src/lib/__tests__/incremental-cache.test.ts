/** @jest-environment node */
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { defineCloudflareConfig } from '@opennextjs/cloudflare';
import '../../../open-next.config';

// Inspect the options passed by the app without loading the Worker adapter into Jest.
jest.mock('@opennextjs/cloudflare', () => ({ defineCloudflareConfig: jest.fn(() => ({})) }));
const cache = jest.mocked(defineCloudflareConfig).mock.calls[0][0]?.incrementalCache;
const testWithoutCache = cache === undefined || cache === 'dummy' ? it : it.skip;

function named(name: ts.PropertyName | undefined, text: string): boolean {
  return !!name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === text;
}

function usesRevalidation(node: ts.Node): true | undefined {
  if (ts.isPropertyAssignment(node) && named(node.name, 'next') && ts.isObjectLiteralExpression(node.initializer)
      && node.initializer.properties.some(prop => named(prop.name, 'revalidate'))) return true;

  if (ts.isVariableStatement(node) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
      && (node.declarationList.flags & ts.NodeFlags.Const)
      && node.declarationList.declarations.some(decl => ts.isIdentifier(decl.name) && decl.name.text === 'revalidate')) return true;

  return ts.forEachChild(node, usesRevalidation);
}

testWithoutCache('fetch and route revalidation require a shared incremental cache in open-next.config.ts', () => {
  const src = resolve(__dirname, '../..');
  const files = ts.sys.readDirectory(src, ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'],
    ['**/__tests__/**', '**/*.test.*', '**/*.spec.*']);
  const offenders = files.filter(file => {
    const code = readFileSync(file, 'utf8');
    return code.includes('revalidate') && usesRevalidation(ts.createSourceFile(file, code, ts.ScriptTarget.Latest));
  });
  expect(offenders.map(file => relative(src, file))).toEqual([]);
});
