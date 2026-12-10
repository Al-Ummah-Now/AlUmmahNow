/**
 * COSTS-ACCURACY (owner 2026-12-06): what the Costs page needs to label every figure.
 *
 *   ai        Workers AI Neurons as Cloudflare measures them (GraphQL aiInferenceAdaptiveGroups,
 *             per UTC day and model) into cf_ai_usage_daily, replacing our own list-price records
 *             (REPORTS_DB ai_usage_daily) for every day Cloudflare has
 *   plans     the account's paid plans from its subscriptions (Billing Read) into cost_settings
 *             'plans_detected': ids only, never prices or payment details
 *   source    one cost_source_days row per source, account and day: measured, final (read after
 *             the day closed) or no_access with the credential, the reason and the missing permission
 *
 * Days before the Cloudflare account moved (2026-12-05) ran on the old account: they are read with
 * the 'cloudflare_old' token when the super admin set one, else recorded as no access to it.
 */
import { accessOfRefusal, CF_ACCOUNTS, plansOfRatePlans, type CfPermission, type CostAccessCredential, type CostAccessReason, type CostPlansDetected, type CostSource, type CostSourceState } from '@al-ummah/shared-types';
import { cloudflareToken, storedCredential, type CredentialEnv } from './credentials';
import { CF_API } from './discover';
import { GRAPHQL_URL } from './graphql';
import { GQL_REFUSED, ProductFetchError } from './products';

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const dayEnd = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().replace('.000Z', 'Z');

// ---------------------------------------------------------------------------------------------
// Which token reads which day
// ---------------------------------------------------------------------------------------------

export interface DayToken {
  token: string;
  accountId: string;
  credential: CostAccessCredential;
}

/**
 * The account this deployment's account replaced and the first day served from the new one, from
 * CF_MOVED_FROM ("<old account id>@<YYYY-MM-DD>", wrangler vars). Unset: there was no move.
 */
export function movedFrom(env: { CF_MOVED_FROM?: string }): { accountId: string; day: string } | null {
  const m = /^([0-9a-f]{32})@(\d{4}-\d{2}-\d{2})$/.exec(String(env.CF_MOVED_FROM ?? '').trim());
  return m ? { accountId: m[1]!, day: m[2]! } : null;
}

/**
 * The token and account for a UTC day: the current account's (the admin's token, else the bound
 * release token) from the move on, the old account's stored token before it. Empty token = no access.
 */
export async function tokenForDay(env: CredentialEnv & { CLOUDFLARE_ACCOUNT_ID?: string; CF_MOVED_FROM?: string }, day: string): Promise<DayToken> {
  const moved = movedFrom(env);
  if (moved && day < moved.day) {
    return { token: (await storedCredential(env, 'cloudflare_old')) ?? '', accountId: moved.accountId, credential: 'cloudflare_old' };
  }
  const { token } = await cloudflareToken(env);
  return { token, accountId: env.CLOUDFLARE_ACCOUNT_ID ?? CF_ACCOUNTS.current, credential: 'cloudflare' };
}

// ---------------------------------------------------------------------------------------------
// cost_source_days
// ---------------------------------------------------------------------------------------------

export interface SourceDay {
  source: CostSource;
  accountId: string;
  day: string;
  state: CostSourceState;
  credential?: CostAccessCredential | null;
  reason?: CostAccessReason | null;
  permission?: CfPermission | null;
  detail?: string | null;
}

/**
 * Records what a source could read for a day. A final day stays final: a later "measured" (an
 * hourly pass that ran late) never downgrades it, while a refusal is always recorded.
 */
export async function recordSourceDay(db: D1Database, s: SourceDay, now: Date): Promise<void> {
  await db
    .prepare(
      `INSERT INTO cost_source_days (source, account_id, day, state, credential, reason, permission, detail, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (source, account_id, day) DO UPDATE SET state = excluded.state, credential = excluded.credential, reason = excluded.reason,
         permission = excluded.permission, detail = excluded.detail, updated_at = excluded.updated_at
       WHERE NOT (cost_source_days.state = 'final' AND excluded.state = 'measured')`,
    )
    .bind(s.source, s.accountId, s.day, s.state, s.credential ?? null, s.reason ?? (s.state === 'no_access' ? 'no_token' : 'ok'), s.permission ?? null, s.detail ? s.detail.slice(0, 300) : null, now.toISOString())
    .run();
}

/** A refused call as a no-access row: which credential, why, and the permission it lacks. */
export function refusalOf(error: unknown, permission: CfPermission): { reason: CostAccessReason; permission: CfPermission | null; detail: string } | null {
  if (!(error instanceof ProductFetchError)) return null;
  const refused = error.status === 401 || error.status === 403 || error.refusal;
  if (!refused) return null;
  return { ...accessOfRefusal(error.status ?? null, error.message, permission), detail: error.message.slice(0, 200) };
}

// ---------------------------------------------------------------------------------------------
// Workers AI (aiInferenceAdaptiveGroups)
// ---------------------------------------------------------------------------------------------

/**
 * Cloudflare's own Neuron count per day and model. Account-wide: inferences are not tagged per
 * Worker, and the 10,000 free Neurons a day are the account's, so this is what Cloudflare bills.
 * Field names as the cf-move costs job read them on both accounts (scripts/cf-move/containers.ts).
 */
export const AI_QUERY = `query WorkersAi($a: String!, $s: Time!, $e: Time!) {
  viewer { accounts(filter: { accountTag: $a }) {
    ai: aiInferenceAdaptiveGroups(limit: 10000, filter: { datetime_geq: $s, datetime_lt: $e }) {
      count
      dimensions { date modelId }
      sum { totalNeurons }
    }
  } }
}`;

export interface AiModelDay {
  day: string;
  model: string;
  neurons: number;
  requests: number;
}

interface AiRow {
  count?: number | null;
  dimensions: { date: string; modelId: string };
  sum: { totalNeurons?: number | null };
}


/** One UTC day of Workers AI on an account, per model. */
export async function fetchAiUsage(token: string, accountId: string, day: string, fetchImpl: typeof fetch): Promise<AiModelDay[]> {
  const res = await fetchImpl(GRAPHQL_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: AI_QUERY, variables: { a: accountId, s: `${day}T00:00:00Z`, e: dayEnd(day) } }),
  });
  if (res.status === 401 || res.status === 403) throw new ProductFetchError(`Cloudflare GraphQL answered HTTP ${res.status}`, false, res.status);
  if (!res.ok) throw new ProductFetchError(`Cloudflare GraphQL answered HTTP ${res.status}`, res.status === 429 || res.status >= 500, res.status);
  const body = (await res.json().catch(() => ({}))) as { data?: { viewer?: { accounts?: { ai?: AiRow[] | null }[] } } | null; errors?: { message?: string }[] | null };
  const err = body.errors?.[0]?.message ? String(body.errors[0].message).slice(0, 160) : '';
  const accounts = body.data?.viewer?.accounts;
  if (err && GQL_REFUSED.test(err)) throw new ProductFetchError(`Cloudflare GraphQL: ${err}`, false, undefined, true);
  if (!accounts && err) throw new ProductFetchError(`Cloudflare GraphQL: ${err}`, false);
  // An empty accounts list: the token cannot see the account at all (a token of another account)
  if (Array.isArray(accounts) && accounts.length === 0) throw new ProductFetchError('Cloudflare GraphQL returned empty accounts (wrong account for this token)', false, undefined, true);
  const byModel = new Map<string, AiModelDay>();
  for (const r of accounts?.[0]?.ai ?? []) {
    if (r.dimensions?.date !== day) continue;
    const model = String(r.dimensions.modelId ?? '').slice(0, 120) || 'unknown';
    const m = byModel.get(model) ?? { day, model, neurons: 0, requests: 0 };
    m.neurons += num(r.sum?.totalNeurons);
    m.requests += num(r.count);
    byModel.set(model, m);
  }
  return [...byModel.values()].map((m) => ({ ...m, neurons: Math.round(m.neurons * 1000) / 1000 }));
}

/** Replaces the day's rows of an account (a model that ran no more is dropped, so a re-run is exact). */
export async function upsertAiUsage(db: D1Database, accountId: string, day: string, rows: AiModelDay[], now: Date): Promise<number> {
  const statements = [
    db.prepare('DELETE FROM cf_ai_usage_daily WHERE day = ? AND account_id = ?').bind(day, accountId),
    ...rows.map((r) => db.prepare('INSERT INTO cf_ai_usage_daily (day, account_id, model, neurons, requests, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(day, accountId, r.model, r.neurons, r.requests, now.toISOString())),
  ];
  await db.batch(statements);
  return rows.length;
}

// ---------------------------------------------------------------------------------------------
// Plans (GET /accounts/{id}/subscriptions, Billing Read)
// ---------------------------------------------------------------------------------------------

interface Subscription {
  rate_plan?: { id?: string | null; public_name?: string | null } | null;
  state?: string | null;
}

/** The account's active subscriptions' rate plan ids, or why they could not be read. */
export async function fetchPlans(token: string, accountId: string, fetchImpl: typeof fetch, now: Date): Promise<CostPlansDetected> {
  const res = await fetchImpl(`${CF_API}/accounts/${accountId}/subscriptions`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  const at = now.toISOString();
  if (res.status === 401 || res.status === 403) return { access: 'no_billing_read', at, ratePlans: [], plans: {} };
  if (res.status === 404) return { access: 'unavailable', at, ratePlans: [], plans: {} };
  if (!res.ok) throw new ProductFetchError(`Cloudflare subscriptions answered HTTP ${res.status}`, res.status === 429 || res.status >= 500, res.status);
  const body = (await res.json().catch(() => ({}))) as { result?: Subscription[] | null };
  if (!Array.isArray(body.result)) throw new ProductFetchError('Cloudflare subscriptions had no result list', false);
  const ratePlans = [...new Set(body.result.filter((s) => !s.state || /^(paid|active|trial)/i.test(s.state)).map((s) => String(s.rate_plan?.id ?? '').slice(0, 80)).filter(Boolean))].sort();
  return { access: 'ok', at, ratePlans, plans: plansOfRatePlans(ratePlans) };
}

export async function recordPlansDetected(db: D1Database, detected: CostPlansDetected, now: Date): Promise<void> {
  await db
    .prepare("INSERT INTO cost_settings (key, value, updated_by, updated_at) VALUES ('plans_detected', ?, 'cost-monitor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at")
    .bind(JSON.stringify(detected), now.toISOString())
    .run();
}

// ---------------------------------------------------------------------------------------------
// Backfill
// ---------------------------------------------------------------------------------------------

/**
 * The month's days before `day` worth reading again: days with no access recorded (a token may
 * have been set since) and, after an account move, the days before it that were never read here
 * (they ran on the old account). Days already read keep their rows; the daily pass finalizes each
 * day the morning after.
 */
export async function daysToFinalize(db: D1Database, source: CostSource, day: string, movedDay: string | null = null): Promise<string[]> {
  const first = `${day.slice(0, 7)}-01`;
  const rows = (await db.prepare('SELECT day, state FROM cost_source_days WHERE source = ? AND day >= ? AND day < ?').bind(source, first, day).all<{ day: string; state: string }>()).results ?? [];
  // One state per day over its accounts' rows: final for any account wins (the day is done), then no access (it is due)
  const rank: Record<string, number> = { final: 2, no_access: 1 };
  const state = new Map<string, string>();
  for (const r of rows) if ((rank[r.state] ?? 0) >= (rank[state.get(r.day) ?? ''] ?? 0)) state.set(r.day, r.state);
  const out: string[] = [];
  for (let t = Date.parse(`${first}T00:00:00Z`); t < Date.parse(`${day}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    const st = state.get(d);
    if (st === 'no_access' || (st === undefined && movedDay !== null && d < movedDay)) out.push(d);
  }
  return out;
}

/**
 * The month's no-access days before `day` whose credential was set, or passed a test, after they
 * were last tried (cost_credentials updated_at / test_at with test_ok = 1): the hourly pass reads
 * these again. A day already final for any account (read before the account move was configured,
 * say) is done. A day tried since (read, or refused again) drops out, so a key that still cannot
 * read is not asked every hour. The release token has no row, so its days wait for the daily pass.
 */
export async function daysToRetry(db: D1Database, source: CostSource, day: string): Promise<string[]> {
  const first = `${day.slice(0, 7)}-01`;
  try {
    const rows = (await db
      .prepare(
        `SELECT DISTINCT d.day AS day FROM cost_source_days d JOIN cost_credentials c ON c.provider = d.credential
         WHERE d.source = ? AND d.state = 'no_access' AND d.day >= ? AND d.day < ? AND c.test_ok = 1
           AND MAX(c.updated_at, COALESCE(c.test_at, c.updated_at)) > d.updated_at
           AND NOT EXISTS (SELECT 1 FROM cost_source_days f WHERE f.source = d.source AND f.day = d.day AND f.state = 'final')
         ORDER BY d.day`,
      )
      .bind(source, first, day)
      .all<{ day: string }>()).results ?? [];
    return rows.map((r) => r.day);
  } catch (error) {
    // cost_credentials not migrated yet (a fresh local database): nothing to retry
    if (/no such table/i.test(String((error as Error)?.message))) return [];
    throw error;
  }
}
