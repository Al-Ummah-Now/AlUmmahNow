/**
 * In-memory D1 stand-in backed by node:sqlite, with the notifications
 * migrations applied, so tests run the real SQL.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { D1Database, D1PreparedStatement } from '../types';

interface SqliteStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): { changes: number | bigint };
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations-notifications');
/** Reports DB (moderation tables) is migrated from admin-api. */
export const REPORTS_MIGRATIONS_DIR = join(__dirname, '..', '..', '..', 'admin-api', 'migrations');

type Sqlite = { DatabaseSync: new (path: string) => SqliteDatabase };

/** The database file as the migrations leave it, built once per test file: replaying them for every test takes seconds in CI. */
const migrated = new Map<string, Buffer>();

function openMigrated(migrationsDir: string): SqliteDatabase {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as Sqlite;
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-d1-'));
  const file = join(dir, 'db');
  try {
    let image = migrated.get(migrationsDir);
    if (!image) {
      const first = new DatabaseSync(':memory:');
      for (const name of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
        first.exec(readFileSync(join(migrationsDir, name), 'utf8'));
      }
      first.prepare('VACUUM INTO ?').run(file);
      image = readFileSync(file);
      migrated.set(migrationsDir, image);
    } else {
      writeFileSync(file, image);
    }
    const raw = new DatabaseSync(file);
    // Nothing is kept on disk: the file is only how the copy gets in
    raw.exec('PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;');
    return raw;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function createSqliteD1(migrationsDir: string = MIGRATIONS_DIR): D1Database & { raw: SqliteDatabase } {
  const raw = openMigrated(migrationsDir);

  const prepare = (sql: string): D1PreparedStatement => {
    let params: unknown[] = [];
    const statement: D1PreparedStatement & { runSync(): Record<string, unknown>[]; runBatch(): { rows: Record<string, unknown>[]; changes: number } } = {
      // Runs the statement and returns its rows (RETURNING rows for writes), like a D1 batch result
      runSync: () => raw.prepare(sql).all(...params).map((r) => ({ ...r })),
      // Like runSync, plus the rows changed by a write without RETURNING (D1 batch results carry meta.changes)
      runBatch: () => {
        if (/^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) return { rows: raw.prepare(sql).all(...params).map((r) => ({ ...r })), changes: 0 };
        return { rows: [], changes: Number(raw.prepare(sql).run(...params).changes) };
      },
      bind: (...values: unknown[]) => {
        params = values;
        return statement;
      },
      first: async <T>(column?: string) => {
        const row = raw.prepare(sql).get(...params);
        if (!row) return null;
        return (column ? row[column] : { ...row }) as T;
      },
      run: async () => {
        const result = raw.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
      all: async <T>() => ({ success: true, results: raw.prepare(sql).all(...params).map((r) => ({ ...r })) as T[] }),
    };
    return statement;
  };

  return {
    raw,
    prepare,
    // Like D1: a batch is one transaction (all or nothing) and batches never interleave
    batch: async <T>(statements: D1PreparedStatement[]) => {
      raw.exec('BEGIN');
      const results: { rows: Record<string, unknown>[]; changes: number }[] = [];
      try {
        for (const s of statements) results.push((s as unknown as { runBatch(): { rows: Record<string, unknown>[]; changes: number } }).runBatch());
        raw.exec('COMMIT');
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
      return results.map((r) => ({ success: true, results: r.rows, meta: { changes: r.changes } })) as never as import('../types').D1Result<T>[];
    },
    exec: async (sql: string) => {
      raw.exec(sql);
      return { count: 1, duration: 0 };
    },
  };
}
