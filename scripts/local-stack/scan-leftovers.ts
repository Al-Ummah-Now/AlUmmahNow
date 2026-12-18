/**
 * Scans every Miniflare store (D1, R2, KV) and the fake external state for leftover
 * test data containing a run marker or run user ID (#1520).
 *
 * Kept separate from boot.ts so unit tests can import it without resolving wrangler/miniflare.
 */
import type { Json } from './configs.ts';
import { fakeStateContaining } from './fake-external.ts';

export interface LeftoverHit {
  store: string;
  location: string;
  sample: string;
}

export interface ScanMiniflare {
  getD1Database(binding: string, worker?: string): Promise<{
    prepare(sql: string): {
      bind(...v: unknown[]): { all<T>(): Promise<{ results: T[] }> };
      all<T>(): Promise<{ results: T[] }>;
    };
  }>;
  getR2Bucket(binding: string, worker?: string): Promise<{
    list(o?: { cursor?: string; limit?: number }): Promise<{ objects: { key: string; size: number }[]; truncated: boolean; cursor?: string }>;
    get(key: string): Promise<{ text(): Promise<string> } | null>;
    head(key: string): Promise<unknown | null>;
  }>;
  getKVNamespace(binding: string, worker?: string): Promise<{
    list(o?: { cursor?: string }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>;
    get(key: string): Promise<string | null>;
  }>;
}

export interface ScanPreparedWorker {
  name: string;
  worker: { app: string };
  local: { config: Json };
}

/** Retries a read on Miniflare's SQLite when a concurrent erasure/cron write briefly holds the lock (#1520). */
export async function retrySqliteBusy<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (attempt >= 6 || !/SQLITE_BUSY|database is locked/i.test(msg)) throw error;
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
}

/**
 * Everything in the stack that still holds `marker` (the run id) or the id of a run user (an
 * auth user whose email starts with e2e+<marker>): every D1 table, every R2 object (bodies up to
 * 256 KB), every KV key and value, the fake Bunny and image store. The seed never matches.
 */
export async function scanLeftovers(
  mf: ScanMiniflare,
  prepared: ScanPreparedWorker[],
  marker: string,
  recordedIds: string[] = [],
  limit = 300,
): Promise<{ marker: string; runUserIds: string[]; hits: LeftoverHit[]; truncated: boolean }> {
  const hits: LeftoverHit[] = [];
  const MAX = Math.min(Math.max(limit, 1), 20_000);
  // A full dump (limit > 300) keeps more of each hit, to tell what the row holds
  const keep = MAX > 300 ? 2000 : 200;
  const add = (hit: LeftoverHit) => {
    if (hits.length < MAX) hits.push({ ...hit, sample: hit.sample.slice(0, keep) });
  };
  const auth = prepared.find((p) => p.worker.app === 'auth');
  const runUserIds: string[] = [...recordedIds];
  if (auth) {
    const db = await mf.getD1Database('AUTH_DB', auth.name);
    const { results } = await retrySqliteBusy(() =>
      db.prepare("SELECT id FROM users WHERE email LIKE 'e2e+' || ? || '%'").bind(marker).all<{ id: string }>(),
    );
    for (const { id } of results) if (!runUserIds.includes(id)) runUserIds.push(id);
  }
  const needles = [marker, ...runUserIds];
  const holds = (text: string) => needles.some((n) => text.includes(n));

  const seen = new Set<string>();
  for (const p of prepared) {
    for (const d of (p.local.config.d1_databases as Json[] | undefined) ?? []) {
      const id = `d1:${String(d.database_id ?? d.database_name)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const db = await mf.getD1Database(String(d.binding), p.name);
      const tables = (await retrySqliteBusy(() =>
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%' AND name NOT LIKE '%_fts%'").all<{ name: string }>(),
      )).results;
      for (const { name } of tables) {
        const rows = (await retrySqliteBusy(() =>
          db.prepare(`SELECT * FROM "${name.replace(/"/g, '')}"`).all<Record<string, unknown>>(),
        )).results;
        for (const row of rows) {
          const text = JSON.stringify(row);
          if (holds(text)) add({ store: `d1:${String(d.database_name)}`, location: name, sample: text });
        }
      }
    }
    for (const b of (p.local.config.r2_buckets as Json[] | undefined) ?? []) {
      const id = `r2:${String(b.bucket_name)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const bucket = await mf.getR2Bucket(String(b.binding), p.name);
      let cursor: string | undefined;
      do {
        const page = await retrySqliteBusy(() => bucket.list({ cursor, limit: 1000 }));
        for (const object of page.objects) {
          if (holds(object.key)) add({ store: id, location: object.key, sample: object.key });
          else if (object.size <= 256 * 1024) {
            let text = '';
            try {
              const obj = await retrySqliteBusy(() => bucket.get(object.key));
              if (obj === null) continue;
              text = await obj.text();
            } catch (error) {
              // Concurrent purge/erasure can unlink an R2 blob between list() and get()/text() (#1520).
              // Only skip when head() resolves to null (key actually gone); propagate real errors.
              const head = await retrySqliteBusy(() => bucket.head(object.key));
              if (head === null) continue;
              throw error;
            }
            if (holds(text)) add({ store: id, location: object.key, sample: text });
          }
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
    for (const k of (p.local.config.kv_namespaces as Json[] | undefined) ?? []) {
      const id = `kv:${String(k.id ?? k.binding)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const kv = await mf.getKVNamespace(String(k.binding), p.name);
      let cursor: string | undefined;
      do {
        const page = await retrySqliteBusy(() => kv.list({ cursor }));
        for (const { name } of page.keys) {
          if (holds(name)) add({ store: `kv:${String(k.binding)}`, location: name, sample: name });
          else {
            let value: string | null;
            try {
              value = await retrySqliteBusy(() => kv.get(name));
            } catch (error) {
              // Concurrent delete between list() and get() can drop the blob before read (#1520).
              // Only skip when a follow-up get() resolves to null; propagate real errors.
              const check = await retrySqliteBusy(() => kv.get(name));
              if (check === null) continue;
              throw error;
            }
            if (value === null) continue;
            if (holds(value)) add({ store: `kv:${String(k.binding)}`, location: name, sample: value });
          }
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
    }
  }
  for (const hit of fakeStateContaining(needles)) add(hit);
  return { marker, runUserIds, hits, truncated: hits.length >= MAX };
}
