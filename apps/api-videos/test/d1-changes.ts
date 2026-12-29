import type { DatabaseSync } from 'node:sqlite';

/** Runs a statement and counts what D1's `meta.changes` counts: every row written, the triggers' too (SQLite's own `changes` leaves those out). */
export function counted<T>(db: DatabaseSync, run: () => T): { result: T; changes: number } {
	const total = () => Number((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n);
	const before = total();
	const result = run();
	return { result, changes: total() - before };
}
