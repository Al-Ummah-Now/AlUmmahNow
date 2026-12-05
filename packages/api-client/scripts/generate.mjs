#!/usr/bin/env node
/**
 * Generates src/generated/operations.ts from the api-videos contract
 * (apps/api-videos/openapi/v1.json, itself generated from the routes; wiki AUN-AGENTS §3.1).
 *
 * Output, per operation (keyed by its operationId):
 * - OPERATIONS: method and path, the only runtime data the client needs;
 * - Operations: TypeScript types for the path, query and header parameters, the request body
 *   and the success body (2xx). Error bodies are not typed per operation: every error is an
 *   ApiErrorBody (shared-types api-error.ts) and the client turns it into an ApiClientError.
 *
 * No dependencies: plain Node, so CI and the drift test run it as is.
 *   node packages/api-client/scripts/generate.mjs           writes the file
 *   node packages/api-client/scripts/generate.mjs --check   exits 1 when the file is stale
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const CONTRACT_PATH = resolve(here, '../../../apps/api-videos/openapi/v1.json');
export const OUTPUT_PATH = resolve(here, '../src/generated/operations.ts');

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const key = (name) => (IDENT.test(name) ? name : JSON.stringify(name));
const literal = (v) => JSON.stringify(v);

function resolveRef(doc, ref) {
	if (!ref.startsWith('#/')) throw new Error(`Unsupported $ref ${ref}`);
	let node = doc;
	for (const part of ref.slice(2).split('/')) node = node?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
	if (!node) throw new Error(`Unresolved $ref ${ref}`);
	return node;
}

/** A JSON Schema (OpenAPI 3.1 dialect, as chanfana writes it) as a TypeScript type. */
export function schemaToTs(doc, schema, indent = '', seen = new Set()) {
	if (schema === true || schema === undefined || schema === null) return 'unknown';
	if (schema === false) return 'never';
	if (schema.$ref) {
		if (seen.has(schema.$ref)) return 'unknown';
		const next = new Set(seen).add(schema.$ref);
		return schemaToTs(doc, resolveRef(doc, schema.$ref), indent, next);
	}
	const withNull = (t) => (schema.nullable === true && t !== 'unknown' ? `${t} | null` : t);
	if ('const' in schema) return withNull(literal(schema.const));
	if (Array.isArray(schema.enum)) return withNull(union(schema.enum.map(literal)));
	if (Array.isArray(schema.allOf)) return withNull(schema.allOf.map((s) => paren(schemaToTs(doc, s, indent, seen))).join(' & ') || 'unknown');
	const alts = schema.anyOf ?? schema.oneOf;
	if (Array.isArray(alts)) return withNull(union(alts.map((s) => schemaToTs(doc, s, indent, seen))));
	const type = schema.type;
	if (Array.isArray(type)) return withNull(union(type.map((t) => schemaToTs(doc, { ...schema, type: t, nullable: false }, indent, seen))));
	switch (type) {
		case 'string':
			return withNull('string');
		case 'number':
		case 'integer':
			return withNull('number');
		case 'boolean':
			return withNull('boolean');
		case 'null':
			return 'null';
		case 'array': {
			if (Array.isArray(schema.prefixItems)) return withNull(`[${schema.prefixItems.map((s) => schemaToTs(doc, s, indent, seen)).join(', ')}]`);
			return withNull(`${paren(schemaToTs(doc, schema.items, indent, seen))}[]`);
		}
		case 'object':
			return withNull(objectToTs(doc, schema, indent, seen));
		default:
			if (schema.properties || schema.additionalProperties) return withNull(objectToTs(doc, schema, indent, seen));
			return 'unknown';
	}
}

function objectToTs(doc, schema, indent, seen) {
	const props = Object.entries(schema.properties ?? {});
	const required = new Set(schema.required ?? []);
	const extra = schema.additionalProperties;
	if (!props.length) {
		if (extra && typeof extra === 'object') return `Record<string, ${schemaToTs(doc, extra, indent, seen)}>`;
		if (extra === false) return 'Record<string, never>';
		return 'Record<string, unknown>';
	}
	const inner = `${indent}\t`;
	const lines = props.map(([name, s]) => `${inner}${key(name)}${required.has(name) ? '' : '?'}: ${schemaToTs(doc, s, inner, seen)};`);
	if (extra && typeof extra === 'object') lines.push(`${inner}[key: string]: unknown;`);
	return `{\n${lines.join('\n')}\n${indent}}`;
}

function union(types) {
	const unique = [...new Set(types)];
	if (!unique.length) return 'never';
	if (unique.includes('unknown')) return 'unknown';
	return unique.length === 1 ? unique[0] : unique.map(paren).join(' | ');
}

function paren(t) {
	return /^[\w$.'"[\]<>, -]+$/.test(t) && !t.includes(' | ') && !t.includes(' & ') ? t : `(${t})`;
}

function paramsOf(doc, op, item, where, indent) {
	const all = [...(item.parameters ?? []), ...(op.parameters ?? [])].map((p) => (p.$ref ? resolveRef(doc, p.$ref) : p));
	const byName = new Map();
	for (const p of all) if (p.in === where) byName.set(p.name, p);
	if (!byName.size) return 'never';
	const inner = `${indent}\t`;
	const lines = [...byName.values()].map((p) => {
		const optional = where !== 'path' && !p.required;
		return `${inner}${key(p.name)}${optional ? '?' : ''}: ${schemaToTs(doc, p.schema, inner)};`;
	});
	return `{\n${lines.join('\n')}\n${indent}}`;
}

function bodyOf(doc, op, indent) {
	const content = op.requestBody?.content;
	if (!content) return 'never';
	const types = [];
	for (const [mime, media] of Object.entries(content)) {
		if (mime.includes('json')) types.push(schemaToTs(doc, media.schema, indent));
		else if (mime === 'multipart/form-data' || mime === 'application/x-www-form-urlencoded') types.push('FormData');
		else types.push('BodyInit');
	}
	return union(types);
}

function responseOf(doc, op, indent) {
	const types = [];
	for (const [status, res] of Object.entries(op.responses ?? {})) {
		if (!/^2\d\d$/.test(status) && status !== '2XX') continue;
		const r = res.$ref ? resolveRef(doc, res.$ref) : res;
		const json = Object.entries(r.content ?? {}).find(([mime]) => mime.includes('json'));
		if (json) types.push(schemaToTs(doc, json[1].schema, indent));
		else if (r.content && Object.keys(r.content).length) types.push('string');
		else types.push('undefined');
	}
	return types.length ? union(types) : 'unknown';
}

/** The generated module's source for a contract document. */
export function generate(doc, contractPath = 'apps/api-videos/openapi/v1.json', command = 'pnpm --filter @al-ummah/api-client generate') {
	const ops = [];
	for (const path of Object.keys(doc.paths ?? {}).sort()) {
		const item = doc.paths[path];
		for (const method of METHODS) {
			const op = item[method];
			if (!op) continue;
			if (!op.operationId) throw new Error(`${method.toUpperCase()} ${path} has no operationId`);
			ops.push({ id: op.operationId, method: method.toUpperCase(), path, op, item });
		}
	}
	ops.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const ids = new Set();
	for (const o of ops) {
		if (ids.has(o.id)) throw new Error(`Duplicate operationId ${o.id}`);
		ids.add(o.id);
	}

	const out = [];
	out.push('/**');
	out.push(` * Generated by packages/api-client/scripts/generate.mjs from ${contractPath}`);
	out.push(` * (contract ${doc.info?.version ?? 'unknown'}). Do not edit: run \`${command}\`.`);
	out.push(' */');
	out.push('/* eslint-disable */');
	out.push('');
	out.push('export type HttpMethod = \'GET\' | \'PUT\' | \'POST\' | \'DELETE\' | \'PATCH\' | \'HEAD\' | \'OPTIONS\';');
	out.push('');
	out.push(`export const CONTRACT_VERSION = ${literal(doc.info?.version ?? '')};`);
	out.push('');
	out.push('/** Method and path of every operation in the contract, by operationId. */');
	out.push('export const OPERATIONS = {');
	for (const o of ops) out.push(`\t${key(o.id)}: { method: ${literal(o.method)}, path: ${literal(o.path)} },`);
	out.push('} as const satisfies Record<string, { method: HttpMethod; path: string }>;');
	out.push('');
	out.push('export type OperationId = keyof typeof OPERATIONS;');
	out.push('');
	out.push('/** Request and success types of every operation. `never` = the operation takes none. */');
	out.push('export interface Operations {');
	for (const o of ops) {
		const i = '\t\t';
		out.push(`\t/** ${o.method} ${o.path}${o.op.summary ? ` — ${String(o.op.summary).replace(/\*\//g, '* /').replace(/\s+/g, ' ')}` : ''} */`);
		out.push(`\t${key(o.id)}: {`);
		out.push(`${i}path: ${paramsOf(doc, o.op, o.item, 'path', i)};`);
		out.push(`${i}query: ${paramsOf(doc, o.op, o.item, 'query', i)};`);
		out.push(`${i}headers: ${paramsOf(doc, o.op, o.item, 'header', i)};`);
		out.push(`${i}body: ${bodyOf(doc, o.op, i)};`);
		out.push(`${i}response: ${responseOf(doc, o.op, i)};`);
		out.push('\t};');
	}
	out.push('}');
	out.push('');
	return out.join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const doc = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8'));
	const source = generate(doc);
	if (process.argv.includes('--check')) {
		let current = '';
		try {
			current = readFileSync(OUTPUT_PATH, 'utf8');
		} catch {
			current = '';
		}
		if (current !== source) {
			process.stderr.write('packages/api-client/src/generated/operations.ts is out of date: run pnpm --filter @al-ummah/api-client generate\n');
			process.exit(1);
		}
	} else {
		writeFileSync(OUTPUT_PATH, source);
	}
}
