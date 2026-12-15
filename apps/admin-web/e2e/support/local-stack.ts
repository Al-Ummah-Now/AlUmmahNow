/**
 * Fast paths into the local E2E stack (docs/testing/LOCAL-STACK.md) through its
 * loopback control API: SQL on a stack database and objects in a stack R2
 * bucket. Only for set-up a spec is not about (roles for this job's accounts,
 * a legacy profile record); never on QA or stage.
 *
 * Swap for the shared fixture builders (apps/web/e2e/release/builders.ts) once
 * they offer roles; this module stays the admin suite's one entry point.
 */
import { LOCAL_STACK, STACK_CONTROL_URL } from './env';

/** The videos/auth database holding users and the rbac tables (seed-d1.ts). */
const AUTH_D1 = 'al-ummah-now-d1';

function control(): string {
  if (!LOCAL_STACK || !STACK_CONTROL_URL) throw new Error('local stack fast paths need E2E_ENV=local');
  const url = new URL(STACK_CONTROL_URL);
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') throw new Error('LOCAL_STACK_CONTROL_URL must be a loopback URL');
  return STACK_CONTROL_URL;
}

const quote = (value: string, rule: RegExp, what: string) => {
  if (!rule.test(value)) throw new Error(`unsafe ${what} for SQL: ${JSON.stringify(value)}`);
  return `'${value}'`;
};
const SAFE_ID = /^[A-Za-z0-9_:.-]{1,128}$/;
const SAFE_EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}$/;

export async function stackSql<T = Record<string, unknown>>(database: string, sql: string): Promise<T[]> {
  const res = await fetch(`${control()}/__stack/d1/${encodeURIComponent(database)}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: sql });
  const body = (await res.json().catch(() => ({}))) as { results?: T[]; error?: string };
  if (!res.ok) throw new Error(`stack SQL on ${database} -> ${res.status} ${body.error ?? ''}`);
  return body.results ?? [];
}

/**
 * Grants a registered account an RBAC role (role_moderator, role_super_admin,
 * role_admin). Tokens carry the roles the account had at sign-in: grant first.
 */
export async function grantRole(email: string, roleId: 'role_admin' | 'role_moderator' | 'role_super_admin'): Promise<void> {
  const users = await stackSql<{ id: string }>(AUTH_D1, `SELECT id FROM users WHERE email = ${quote(email.toLowerCase(), SAFE_EMAIL, 'email')} AND deleted_at IS NULL`);
  if (!users[0]) throw new Error(`no local user ${email}`);
  const user = quote(users[0].id, SAFE_ID, 'user id');
  await stackSql(AUTH_D1, `INSERT OR IGNORE INTO rbac_user_roles (user_id, role_id, tenant_id, assigned_at, assigned_by) VALUES (${user}, ${quote(roleId, SAFE_ID, 'role id')}, 'default', unixepoch()*1000, 'e2e-admin')`);
  const roles = await stackSql<{ role_id: string }>(AUTH_D1, `SELECT role_id FROM rbac_user_roles WHERE user_id = ${user} AND tenant_id = 'default'`);
  if (!roles.some((r) => r.role_id === roleId)) throw new Error(`${roleId} was not granted to ${email}`);
}

/**
 * Runs a worker's scheduled handler now (POST /__stack/scheduled), for the purges the admin only
 * queues for the cron: admin-api's hourly tick (the 5-minute cron at the top of an hour) runs the trash
 * cleanup and the restorable purge run, whose videos job is the deletion cleanup (runRestorablePurge).
 * api-videos' '47 * * * *' is only a safety net now (it purges when no pass ran for 3 hours).
 */
export async function runCron(app: 'api-videos' | 'admin-api', cron: string, time = new Date()): Promise<void> {
  const res = await fetch(`${control()}/__stack/scheduled/${app}?cron=${encodeURIComponent(cron)}&time=${encodeURIComponent(time.toISOString())}`, { method: 'POST' });
  const body = (await res.json().catch(() => ({}))) as { outcome?: string; error?: string };
  if (!res.ok || body.outcome !== 'ok') throw new Error(`${app} cron ${cron} -> ${res.status} ${body.outcome ?? body.error ?? ''}`);
}

/**
 * MessageType.UserDataErased (shared-types queue.ts). The e2e suite keeps its imports local;
 * test/e2e-message-types.test.ts fails when the enum moves.
 */
export const USER_DATA_ERASED = 68;

/**
 * OWNERSHIP_ADMIN_COLS_VERSION (shared-types search/ownership.ts): a content_ownership row a spec writes
 * by hand carries it, or the whole admin index reads as stale and the next list rebuilds it for every
 * spec running beside this one (and indexes their R2-only objects). test/e2e-message-types.test.ts
 * fails when the shared value moves.
 */
export const OWNERSHIP_ADMIN_COLS = 2;

/**
 * Queues the processor's account-erasure step (UserDataErased) for a user, as the product does when
 * an erasure completes (idempotent). For a run account the GDPR delete cannot reach: one that never
 * had a password (an invited creator) cannot sign in to erase itself.
 */
export async function queueErasureStep(userId: string): Promise<void> {
  const message = { id: crypto.randomUUID(), type: USER_DATA_ERASED, payload: { userId, timestamp: new Date().toISOString(), source: 'e2e-teardown' }, timestamp: Date.now() };
  const res = await fetch(`${control()}/__stack/queue/api-videos/queue`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message) });
  if (!res.ok) throw new Error(`erasure step for ${userId} -> ${res.status} ${await res.text()}`);
}

/**
 * One hourly tick of admin-api (the restorable purge run: admin-api's own steps, then the videos side's
 * 'retention.purge-deleted' job, which purges what is due on api-videos; lib/retention-purge.ts). A run may
 * take a few ticks (one that was open finishes first, a purge job a row started is recorded by the next
 * pass), so specs run it on every poll until what they wait for is gone.
 */
export async function runRestorablePurge(): Promise<void> {
  await runCron('admin-api', '*/5 * * * *', topOfHour());
}

/**
 * One whole restorable purge pass that starts after this call: admin-api's hourly tick, run until a run
 * created now has finished. One tick is not enough when a run is already open (an earlier tick's run
 * waiting on its videos job): that tick only finishes the open run, whose steps ran before this call, so
 * a purge requested since then waits for the next pass. Ticks are run again while the run is open; each
 * reads its videos job, and the first after it finished starts the fresh run.
 */
export async function runFullRestorablePurge(timeoutMs = 90_000): Promise<void> {
  const since = new Date().toISOString();
  const deadline = Date.now() + timeoutMs;
  let last: { status: string; created_at: string } | undefined;
  for (;;) {
    await runRestorablePurge();
    // idx_retention_purge_runs_latest (purge, created_at DESC)
    [last] = await stackSql<{ status: string; created_at: string }>(
      'al-ummah-now-reports',
      "SELECT status, created_at FROM retention_purge_runs WHERE purge = 'restorable' ORDER BY created_at DESC LIMIT 1",
    );
    if (last && last.created_at >= since && last.status !== 'queued' && last.status !== 'running') {
      if (last.status !== 'succeeded') throw new Error(`the restorable purge run ended ${last.status}`);
      return;
    }
    if (Date.now() > deadline) throw new Error(`no whole restorable purge pass in ${Math.round(timeoutMs / 1000)} s (latest run: ${JSON.stringify(last ?? null)})`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** The top of the current UTC hour (admin-api's hourly tick). */
export function topOfHour(now = new Date()): Date {
  const t = new Date(now);
  t.setUTCMinutes(0, 0, 0);
  return t;
}

/** Every key of a stack R2 bucket under `prefix` (GET /__stack/r2/<bucket>?prefix=). */
export async function stackR2Keys(bucket: string, prefix = ''): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | null = null;
  do {
    const qs = new URLSearchParams({ prefix, ...(cursor ? { cursor } : {}) });
    const res = await fetch(`${control()}/__stack/r2/${encodeURIComponent(bucket)}?${qs}`);
    const body = (await res.json().catch(() => ({}))) as { keys?: string[]; cursor?: string | null; error?: string };
    if (!res.ok) throw new Error(`listing ${bucket}/${prefix} -> ${res.status} ${body.error ?? ''}`);
    keys.push(...(body.keys ?? []));
    cursor = body.cursor ?? null;
  } while (cursor);
  return keys;
}

/**
 * Deletes every row of `table` whose text columns contain one of `markers` (the run id, the run
 * users' ids). For history tables the product never deletes from (jobs, deletions, tombstones,
 * search rows of purged content); returns how many rows went.
 */
export async function eraseRowsMentioning(database: string, table: string, markers: string[]): Promise<number> {
  const safe = markers.filter((m) => /^[A-Za-z0-9_:.+@-]{6,128}$/.test(m));
  if (!safe.length || !/^[a-z_][a-z0-9_]*$/i.test(table)) return 0;
  // The table-valued pragma: D1 refuses PRAGMA statements through a prepared query
  const columns = (await stackSql<{ name: string; type: string }>(database, `SELECT name, type FROM pragma_table_info('${table}')`)).filter((c) => /TEXT|^$/i.test(c.type)).map((c) => c.name);
  // One query per column: D1 caps an expression tree at depth 100, which every-column-by-every-marker exceeds
  let erased = 0;
  for (const c of columns) {
    const where = safe.map((m) => `instr(CAST("${c}" AS TEXT), '${m}') > 0`).join(' OR ');
    const [{ n }] = await stackSql<{ n: number }>(database, `SELECT count(*) AS n FROM ${table} WHERE ${where}`);
    if (n) await stackSql(database, `DELETE FROM ${table} WHERE ${where}`);
    erased += n;
  }
  return erased;
}

/** What the end-of-job leftover check would report for this run (GET /__stack/leftovers). */
export async function stackLeftovers(marker: string, userIds: string[]): Promise<{ store: string; location: string }[]> {
  const qs = new URLSearchParams({ marker, ids: userIds.join(',') });
  const res = await fetch(`${control()}/__stack/leftovers?${qs}`);
  if (!res.ok) throw new Error(`leftovers -> ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { hits: { store: string; location: string }[] }).hits;
}

/** An object in a stack R2 bucket (bucket_name of the app's top-level wrangler config). */
export function stackR2(method: 'GET' | 'PUT' | 'DELETE', bucket: string, key: string, body?: unknown): Promise<Response> {
  return fetch(`${control()}/__stack/r2/${encodeURIComponent(bucket)}/${encodeURIComponent(key)}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** One key of a stack KV namespace by its binding: its value, or null. */
export async function stackKvGet(binding: string, key: string): Promise<string | null> {
  const res = await fetch(`${control()}/__stack/kv/${encodeURIComponent(binding)}/${encodeURIComponent(key)}`);
  if (!res.ok) throw new Error(`KV GET ${binding} ${key} -> ${res.status}`);
  return ((await res.json()) as { value: string | null }).value;
}

/** Writes one key of a stack KV namespace; null deletes it. */
export async function stackKvPut(binding: string, key: string, value: string | null): Promise<void> {
  const res = await fetch(`${control()}/__stack/kv/${encodeURIComponent(binding)}/${encodeURIComponent(key)}`, value === null ? { method: 'DELETE' } : { method: 'PUT', body: value });
  if (!res.ok) throw new Error(`KV write ${binding} ${key} -> ${res.status}`);
}
