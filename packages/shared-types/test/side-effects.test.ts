/**
 * package.json `sideEffects` lets a bundler leave out every module a page doesn't use. A module that does something
 * for others just by being loaded (a registration, a global, a setting of a library) must be on that list, or a
 * bundler may drop it and nobody notices. This reads every module and compares.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Modules whose loading code only fills tables of their own: whoever imports the module gets them filled. */
const OWN_TABLES = new Set(['category-suggestion.ts', 'natural-title.ts', 'search/glossary.ts']);

/** The library setting every schema module loads (zod-jitless.test.ts holds them to it). */
const LISTED_IMPORT = /^import '(\.\.?\/)+zod-setup(\.ts)?';$/;

/** What a module does when it is loaded, besides declaring things. */
function effects(source: string): string[] {
	const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
	const found: string[] = [];
	const mutates = (node: ts.Node): void => {
		if (ts.isFunctionLike(node)) return;
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && /^\(*(globalThis|self|window|process)\b/.test(node.left.getText())) found.push(node.getText());
		ts.forEachChild(node, mutates);
	};
	for (const node of file.statements) {
		if (ts.isImportDeclaration(node)) {
			// A listed module is kept wherever the module that imports it is
			if (!node.importClause && !LISTED_IMPORT.test(node.getText())) found.push(node.getText());
		} else if (ts.isVariableStatement(node) || ts.isExportAssignment(node) || ts.isClassDeclaration(node)) {
			mutates(node);
		} else if (!ts.isFunctionDeclaration(node) && !ts.isInterfaceDeclaration(node) && !ts.isTypeAliasDeclaration(node)
			&& !ts.isEnumDeclaration(node) && !ts.isExportDeclaration(node) && !ts.isModuleDeclaration(node) && !ts.isEmptyStatement(node)) {
			found.push(node.getText());
		}
	}
	return found.map((text) => text.replace(/\s+/g, ' ').slice(0, 100));
}

const modules = readdirSync(`${ROOT}src`, { recursive: true, encoding: 'utf8' }).filter((name) => /\.ts$/.test(name) && !name.endsWith('.d.ts'));
const listed = (JSON.parse(readFileSync(`${ROOT}package.json`, 'utf8')) as { sideEffects: string[] }).sideEffects;

describe('shared-types sideEffects', () => {
	it('lists exactly the modules that do something for others when loaded, as source and as built', () => {
		const withEffects = modules.filter((name) => effects(readFileSync(`${ROOT}src/${name}`, 'utf8')).length && !OWN_TABLES.has(name)).sort();
		const expected = [...withEffects.map((name) => `./dist/${name.replace(/\.ts$/, '.js')}`), ...withEffects.map((name) => `./src/${name}`), '*.css'];
		assert.deepEqual([...listed].sort(), expected.sort(), 'A module that registers something, sets a global or configures a library when it is loaded must be in package.json sideEffects (./dist/….js and ./src/….ts). If it only fills a table of its own, add it to OWN_TABLES here.');
		for (const path of listed) if (path.startsWith('./src/')) assert.ok(existsSync(ROOT + path), path);
	});

	it('the modules that fill tables only touch what they declare themselves', () => {
		for (const name of OWN_TABLES) {
			const text = readFileSync(`${ROOT}src/${name}`, 'utf8');
			const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
			const imported = new Set<string>();
			for (const node of file.statements) {
				if (!ts.isImportDeclaration(node) || node.importClause?.isTypeOnly) continue;
				const names = node.importClause?.namedBindings;
				if (names && ts.isNamedImports(names)) for (const el of names.elements) imported.add(el.name.text);
			}
			const written: string[] = [];
			const visit = (node: ts.Node): void => {
				if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(set|add|push|delete|clear|unshift|splice)$/.test(node.expression.name.text)) written.push(node.expression.expression.getText());
				if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) written.push(node.left.getText().split(/[.[]/)[0]!);
				ts.forEachChild(node, visit);
			};
			for (const node of file.statements) if (ts.isExpressionStatement(node) || ts.isForOfStatement(node)) visit(node);
			assert.deepEqual(written.filter((target) => imported.has(target) || /^(globalThis|self|window|process)\b/.test(target)), [], name);
		}
	});

	it('sees a registration, a global, a library setting and a bare import; not a declaration', () => {
		assert.equal(effects("import { register } from './x';\nregister({ a: 1 });").length, 1);
		assert.equal(effects('(globalThis as any).flag = 1;').length, 1);
		assert.equal(effects('export const a = ((globalThis as any).flag = 1);').length, 1);
		assert.equal(effects("import './polyfill';").length, 1);
		assert.equal(effects('if (true) { console.log(1); }').length, 1);
		assert.deepEqual(effects("import { z } from './zod.ts';\nexport const S = z.object({});\nexport function f() { globalThis.x = 1; }\nexport enum E { A }\nexport type T = string;\nexport * from './y';"), []);
	});
});
