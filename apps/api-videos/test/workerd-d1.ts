/**
 * SEARCH_DB on the Workers runtime (Miniflare's D1, the engine production runs), for what node:sqlite
 * cannot show: D1's own row counts and its planner. The schema is the committed snapshot's.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Miniflare } from 'miniflare';

type Meta = { meta?: { rows_read?: number; rows_written?: number } };

/** The snapshot's statements (one a line), in the order they can run. */
function schema(): string[] {
	const lines = readFileSync(join(__dirname, '..', 'migrations', 'search.schema.snapshot.sql'), 'utf8').split('\n').filter((l) => /^CREATE /i.test(l));
	const virtual = lines.filter((l) => /^CREATE VIRTUAL TABLE/i.test(l));
	const names = virtual.map((l) => /TABLE\s+["']?(\w+)/i.exec(l)![1]);
	// A full-text table makes its own shadow tables
	const own = (l: string) => names.some((n) => new RegExp(`^CREATE TABLE ["']?${n}_(config|data|docsize|idx|content)\\b`, 'i').test(l));
	const rank = (l: string) => (/^CREATE (VIRTUAL )?TABLE/i.test(l) ? 0 : /INDEX/i.test(l.slice(0, 24)) ? 1 : 2);
	return lines.filter((l) => !own(l)).sort((a, b) => rank(a) - rank(b));
}

export interface CountedD1 {
	/** The database, adding up the rows its statements read and wrote */
	db: D1Database;
	rows: { read: number; written: number };
	/** Rows read and written by `work` alone */
	measure<T>(work: () => Promise<T>): Promise<{ value: T; read: number; written: number }>;
	plan(sql: string, params: unknown[]): Promise<string[]>;
	dispose(): Promise<void>;
}

export async function workerdSearchDb(): Promise<CountedD1> {
	const runtime = new Miniflare({ modules: true, script: 'export default { fetch: () => new Response() }', d1Databases: { SEARCH_DB: 'search' } });
	const raw = (await runtime.getD1Database('SEARCH_DB')) as unknown as D1Database;
	const statements = schema();
	for (let i = 0; i < statements.length; i += 50) await raw.batch(statements.slice(i, i + 50).map((sql) => raw.prepare(sql.replace(/;\s*$/, ''))));

	const rows = { read: 0, written: 0 };
	const count = <T extends Meta>(result: T): T => {
		rows.read += result.meta?.rows_read ?? 0;
		rows.written += result.meta?.rows_written ?? 0;
		return result;
	};
	const inner = new WeakMap<object, D1PreparedStatement>();
	const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
		const counted = {
			bind: (...values: unknown[]) => wrap(statement.bind(...values)),
			run: async () => count(await statement.run()),
			all: async () => count(await statement.all()),
			// first() does not say what it read
			first: async () => (count(await statement.all()).results[0] as never) ?? null,
		} as unknown as D1PreparedStatement;
		inner.set(counted, statement);
		return counted;
	};
	const db = {
		prepare: (sql: string) => wrap(raw.prepare(sql)),
		batch: async (list: D1PreparedStatement[]) => (await raw.batch(list.map((s) => inner.get(s)!))).map(count),
	} as unknown as D1Database;
	return {
		db,
		rows,
		async measure(work) {
			const before = { ...rows };
			const value = await work();
			return { value, read: rows.read - before.read, written: rows.written - before.written };
		},
		plan: async (sql, params) => (await raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>()).results.map((r) => r.detail),
		dispose: () => runtime.dispose(),
	};
}
