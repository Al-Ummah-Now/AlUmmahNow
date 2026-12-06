import { Cloudflare, segment } from './cloudflare.ts';
import type { Item } from './discovery.ts';

// Read-only: al-ummah's container applications on one account, what each costs per UTC day and how many instances
// each keeps allocated per hour. Only GET list calls and GraphQL analytics queries (the client is read-only), only
// applications whose name is al-ummah's (the account is shared): other projects are filtered out before any usage is
// asked for. Logs are public: names, counts, units and dollars only. No ids.

/** Containers list prices (Workers Paid), the same as packages/shared-types CF_METERS; before the account's allowance. */
export const PRICE = { gibSecond: 0.0000025, vcpuSecond: 0.00002, gbSecond: 0.00000007 } as const;
/** Memory per instance type (GiB), to turn allocated memory into instance-hours. */
export const INSTANCE_GIB: Record<string, number> = { lite: 0.25, basic: 1, 'standard-1': 4, 'standard-2': 6, 'standard-3': 8, 'standard-4': 12 };

const GIB = 1024 ** 3;

/** Cloudflare keeps these datasets 4 weeks and 4 days: start at last month's 1st, or 31 days back when that is older. */
export const analyticsSince = (now: Date) => {
  const lastMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1);
  const kept = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 31 * 86_400_000;
  return new Date(Math.max(lastMonth, kept));
};

export const isOurs = (name: string) => /^(al-?ummah|alummah)/i.test(name);
export const envOf = (name: string) => /(-|_)qa($|-|_)/i.test(name) ? 'qa' : /(-|_)(stage|staging)($|-|_)/i.test(name) ? 'stage'
  : /(^|-)(pr-?\d+|preview|dev|local)($|-)/i.test(name) ? 'preview' : 'production';

export interface UsageRow {
  dimensions: { applicationId: string; date?: string; datetimeHour?: string };
  sum: { cpuTimeSec?: number | null; allocatedMemory?: number | null; allocatedDisk?: number | null; txBytes?: number | null };
}

export interface Bucket {
  app: string;
  key: string;
  vcpuS: number;
  memoryGibS: number;
  diskGbS: number;
  egressGb: number;
  usd: number;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Usage rows → one bucket per application and day (or hour), priced at list. Rows of other applications are dropped. */
export function buckets(rows: UsageRow[], names: Map<string, string>, keyOf: (row: UsageRow) => string | undefined): Bucket[] {
  const out = new Map<string, Bucket>();
  for (const row of rows) {
    const app = names.get(String(row.dimensions.applicationId));
    const key = keyOf(row);
    if (!app || !key) continue;
    const b = out.get(app + '|' + key) ?? { app, key, vcpuS: 0, memoryGibS: 0, diskGbS: 0, egressGb: 0, usd: 0 };
    b.vcpuS += num(row.sum.cpuTimeSec);
    b.memoryGibS += num(row.sum.allocatedMemory) / GIB;
    b.diskGbS += num(row.sum.allocatedDisk) / 1e9;
    b.egressGb += num(row.sum.txBytes) / 1e9;
    out.set(app + '|' + key, b);
  }
  for (const b of out.values()) b.usd = b.vcpuS * PRICE.vcpuSecond + b.memoryGibS * PRICE.gibSecond + b.diskGbS * PRICE.gbSecond;
  return [...out.values()].sort((a, b) => a.app.localeCompare(b.app) || a.key.localeCompare(b.key));
}

/** Instances allocated on average over a span: memory-seconds over the instance type's memory and the span. */
export const avgInstances = (memoryGibS: number, instanceType: string, seconds: number) =>
  memoryGibS / ((INSTANCE_GIB[instanceType] ?? 12) * seconds);

/** The applications' days, one query per UTC day: the dataset refuses longer spans. */
const DAILY = `query($a: String!, $s: Time!, $e: Time!, $apps: [String!]) { viewer { accounts(filter: {accountTag: $a}) {
  c: containersUsageAdaptiveGroups(limit: 10000, filter: {datetime_geq: $s, datetime_lt: $e, applicationId_in: $apps}) {
    dimensions { applicationId date } sum { cpuTimeSec allocatedMemory allocatedDisk txBytes } } } } }`;
const HOURLY = `query($a: String!, $s: Time!, $e: Time!, $apps: [String!]) { viewer { accounts(filter: {accountTag: $a}) {
  c: containersUsageAdaptiveGroups(limit: 10000, filter: {datetime_geq: $s, datetime_lt: $e, applicationId_in: $apps}) {
    dimensions { applicationId datetimeHour } sum { cpuTimeSec allocatedMemory allocatedDisk txBytes } } } } }`;

type Usage = { viewer?: { accounts?: { c?: UsageRow[] }[] } };

async function usage(account: Cloudflare, query: string, apps: string[], since: Date, until: Date, chunkDays: number) {
  const rows: UsageRow[] = [];
  for (let s = since.getTime(); s < until.getTime(); s += chunkDays * 86_400_000) {
    const e = Math.min(until.getTime(), s + chunkDays * 86_400_000);
    const { result } = await account.call<Usage>('POST', '/graphql', {
      query, variables: { a: account.id, s: new Date(s).toISOString(), e: new Date(e).toISOString(), apps },
    });
    rows.push(...(result?.viewer?.accounts?.[0]?.c ?? []));
  }
  return rows;
}

const usd = (v: number) => '$' + v.toFixed(2);
const h = (seconds: number) => (seconds / 3600).toFixed(1);

/** One account's report. Returns the month-to-date total of al-ummah containers (list price). */
export async function containerReport(account: Cloudflare, label: string, log: (line: string) => void, now = new Date()): Promise<number> {
  const reason = (error: unknown) => (error instanceof Error ? error.message : 'unknown failure').replaceAll(account.id, '<account>');
  log('');
  log(`# Containers on the ${label} account`);
  let listed: Item[];
  try {
    listed = await account.list<Item>(account.account + '/containers/applications');
  } catch (error) {
    log('applications unreadable: ' + reason(error));
    return 0;
  }
  const ours = listed.filter((a) => isOurs(String(a.name ?? '')));
  log(`${ours.length} al-ummah application(s); ${listed.length - ours.length} other application(s) on the account (not read).`);
  if (!ours.length) return 0;
  const names = new Map(ours.map((a) => [String(a.id), String(a.name)]));
  const types = new Map(ours.map((a) => [String(a.name), String(a.instance_type ?? (a.configuration as Item | undefined)?.instance_type ?? 'standard-4')]));
  log('');
  log('| Application | Env | Instance type | max_instances | Instances now | Created | Updated |');
  log('|---|---|---|---|---|---|---|');
  for (const a of ours) {
    let now = '?';
    try {
      const inst = await account.get<Item[] | { instances?: Item[] }>(account.account + '/containers/applications/' + segment(String(a.id)) + '/instances');
      const list = Array.isArray(inst) ? inst : inst?.instances ?? [];
      const states = new Map<string, number>();
      for (const i of list) {
        const raw = i.state ?? i.status ?? (i.current_placement as Item | undefined)?.status ?? 'unknown';
        const state = typeof raw === 'object' && raw !== null ? String((raw as Item).current ?? (raw as Item).status ?? JSON.stringify(raw).slice(0, 60)) : String(raw);
        states.set(state, (states.get(state) ?? 0) + 1);
      }
      now = `${list.length}` + (states.size ? ' (' + [...states].map(([s, n]) => `${s} ${n}`).join(', ') + ')' : '');
    } catch (error) {
      const health = (a.health as Item | undefined)?.instances as Item | undefined;
      now = health ? Object.entries(health).map(([k, v]) => `${k} ${v}`).join(', ') : 'unreadable: ' + reason(error).slice(0, 80);
    }
    log(`| ${a.name} | ${envOf(String(a.name))} | ${types.get(String(a.name))} | ${a.max_instances ?? '?'} | ${now} | ${String(a.created_at ?? '').slice(0, 16)} | ${String(a.updated_at ?? '').slice(0, 16)} |`);
  }

  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const since = analyticsSince(now);
  let mtd = 0;
  try {
    const days = buckets(await usage(account, DAILY, [...names.keys()], since, now, 1), names, (r) => r.dimensions.date);
    log('');
    log(`## Per day (UTC), ${since.toISOString().slice(0, 10)} → now, list price before allowances`);
    log('');
    log('| Day | Application | Env | $ | vCPU-h used | Memory GiB-h | Avg instances allocated | Egress GB |');
    log('|---|---|---|---|---|---|---|---|');
    for (const d of days) {
      if (d.usd < 0.005 && d.memoryGibS === 0) continue;
      log(`| ${d.key} | ${d.app} | ${envOf(d.app)} | ${usd(d.usd)} | ${h(d.vcpuS)} | ${h(d.memoryGibS)} | ${avgInstances(d.memoryGibS, types.get(d.app) ?? '', 86_400).toFixed(2)} | ${d.egressGb.toFixed(2)} |`);
    }
    const monthOf = (key: string) => key.slice(0, 7);
    const totals = new Map<string, number>();
    for (const d of days) totals.set(monthOf(d.key) + ' ' + d.app, (totals.get(monthOf(d.key) + ' ' + d.app) ?? 0) + d.usd);
    log('');
    log('| Month | Application | $ |');
    log('|---|---|---|');
    for (const [k, v] of [...totals].sort()) log(`| ${k.split(' ')[0]} | ${k.split(' ')[1]} | ${usd(v)} |`);
    mtd = days.filter((d) => d.key >= monthStart.toISOString().slice(0, 10)).reduce((s, d) => s + d.usd, 0);
    log('');
    log(`Month to date on this account: ${usd(mtd)}.`);
  } catch (error) {
    log('daily usage unreadable: ' + reason(error));
  }
  try {
    const hours = buckets(await usage(account, HOURLY, [...names.keys()], new Date(now.getTime() - 48 * 3_600_000), now, 1), names, (r) => r.dimensions.datetimeHour);
    log('');
    log('## Per hour, last 48 h (UTC): instances allocated on average, vCPU used');
    log('');
    log('| Hour | Application | $ | Avg instances allocated | vCPU-min used |');
    log('|---|---|---|---|---|');
    for (const b of hours) {
      if (b.memoryGibS === 0 && b.vcpuS === 0) continue;
      log(`| ${b.key.slice(5, 13)} | ${b.app} | ${usd(b.usd)} | ${avgInstances(b.memoryGibS, types.get(b.app) ?? '', 3600).toFixed(2)} | ${(b.vcpuS / 60).toFixed(1)} |`);
    }
  } catch (error) {
    log('hourly usage unreadable: ' + reason(error));
  }
  return mtd;
}

// ---------------------------------------------------------------------------------------------
// Workers AI: Cloudflare's own neuron count (account-wide: models are not tagged per project)
// ---------------------------------------------------------------------------------------------

/** Workers AI list price per 1,000 neurons, and the free neurons per UTC day (Workers Paid). */
export const AI = { usdPerKNeurons: 0.011, freePerDay: 10_000 } as const;

/** What Cloudflare bills for one day's neurons: only those past the day's free allowance. */
export const aiBilledUsd = (neurons: number) => (Math.max(0, neurons - AI.freePerDay) / 1000) * AI.usdPerKNeurons;

const AI_DAILY = `query($a: String!, $s: Time!, $e: Time!) { viewer { accounts(filter: {accountTag: $a}) {
  ai: aiInferenceAdaptiveGroups(limit: 10000, filter: {datetime_geq: $s, datetime_lt: $e}) {
    dimensions { date modelId } sum { totalNeurons } count } } } }`;

type AiRow = { dimensions: { date: string; modelId: string }; sum: { totalNeurons?: number | null }; count?: number | null };

/** One account's Workers AI per day and model. Returns the month's billed total (after each day's allowance). */
export async function aiReport(account: Cloudflare, label: string, log: (line: string) => void, now = new Date()): Promise<number> {
  const reason = (error: unknown) => (error instanceof Error ? error.message : 'unknown failure').replaceAll(account.id, '<account>');
  const since = analyticsSince(now);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  log('');
  log(`# Workers AI on the ${label} account (Cloudflare's count, every project on the account)`);
  const rows: AiRow[] = [];
  try {
    for (let s = since.getTime(); s < now.getTime(); s += 86_400_000) {
      const e = Math.min(now.getTime(), s + 86_400_000);
      const { result } = await account.call<{ viewer?: { accounts?: { ai?: AiRow[] }[] } }>('POST', '/graphql', {
        query: AI_DAILY, variables: { a: account.id, s: new Date(s).toISOString(), e: new Date(e).toISOString() },
      });
      rows.push(...(result?.viewer?.accounts?.[0]?.ai ?? []));
    }
  } catch (error) {
    log('unreadable: ' + reason(error));
    return 0;
  }
  rows.sort((a, b) => a.dimensions.date.localeCompare(b.dimensions.date) || a.dimensions.modelId.localeCompare(b.dimensions.modelId));
  log('');
  log('| Day | Model | Neurons | Calls |');
  log('|---|---|---|---|');
  const perDay = new Map<string, number>();
  for (const r of rows) {
    const n = num(r.sum.totalNeurons);
    perDay.set(r.dimensions.date, (perDay.get(r.dimensions.date) ?? 0) + n);
    log(`| ${r.dimensions.date} | ${r.dimensions.modelId} | ${Math.round(n)} | ${num(r.count)} |`);
  }
  log('');
  log('| Day | Neurons | Billed (after 10k free) |');
  log('|---|---|---|');
  let month = 0;
  for (const [day, n] of [...perDay].sort()) {
    log(`| ${day} | ${Math.round(n)} | ${usd(aiBilledUsd(n))} |`);
    if (day >= monthStart) month += aiBilledUsd(n);
  }
  log('');
  log(`Workers AI billed this month on this account: ${usd(month)} (${rows.length ? 'measured' : 'no usage'}).`);
  return month;
}

// ---------------------------------------------------------------------------------------------
// Our own cost tables (read-only SELECTs on the target account's D1)
// ---------------------------------------------------------------------------------------------

/** Only one plain SELECT: the D1 query endpoint is a POST, so the read-only client cannot guard it. */
export function assertSelect(sql: string) {
  if (!/^\s*SELECT\b/i.test(sql) || sql.replace(/;\s*$/, '').includes(';')) throw new Error('Only a single SELECT is allowed');
  return sql;
}

const redact = (text: string) => text.replace(/\b[a-f0-9]{32}\b/gi, '<id>');

export async function costTables(account: Cloudflare, log: (line: string) => void, now = new Date()) {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  const from = new Date(Date.parse(monthStart) - 14 * 86_400_000).toISOString().slice(0, 10);
  const databases = await account.list<Item>(account.account + '/d1/database', { per_page: 100 });
  const idOf = (name: string) => databases.find((d) => d.name === name)?.uuid as string | undefined;
  const select = async (db: string, sql: string) => {
    const id = idOf(db);
    if (!id) {
      log(`${db}: not on this account`);
      return;
    }
    try {
      const { result } = await account.call<{ results?: Record<string, unknown>[] }[]>('POST', account.account + '/d1/database/' + segment(id) + '/query', { sql: assertSelect(sql) });
      const rows = result?.[0]?.results ?? [];
      if (!rows.length) {
        log('(no rows)');
        return;
      }
      const cols = Object.keys(rows[0]!);
      log('| ' + cols.join(' | ') + ' |');
      log('|' + cols.map(() => '---').join('|') + '|');
      for (const r of rows) log('| ' + cols.map((c) => redact(String(r[c] ?? '')).slice(0, 160).replaceAll('|', '/')).join(' | ') + ' |');
    } catch (error) {
      log(`${db}: unreadable: ` + redact(error instanceof Error ? error.message : 'unknown failure'));
    }
  };
  for (const suffix of ['', '-stage']) {
    const db = 'al-ummah-now-costs' + suffix;
    log('');
    log(`## ${db}: container_usage_daily since ${from}`);
    await select(db, `SELECT day, app, env, ROUND(cost_usd, 2) AS usd, ROUND(vcpu_s / 3600, 2) AS vcpu_h, ROUND(memory_gib_s / 3600, 1) AS mem_gib_h, updated_at FROM container_usage_daily WHERE day >= '${from}' ORDER BY day, app`);
    log('');
    log(`## ${db}: cost_product_daily this month`);
    await select(db, `SELECT day, env, product, ROUND(quantity, 1) AS quantity, unit, ROUND(cost_usd, 2) AS usd, source FROM cost_product_daily WHERE day >= '${monthStart}' ORDER BY product, day, env`);
    log('');
    log(`## ${db}: Cloudflare credential tests and the last collector runs`);
    await select(db, `SELECT provider, test_at, SUBSTR(test_message, 1, 120) AS test_message FROM cost_credentials`);
    await select(db, `SELECT kind, status, started_at, SUBSTR(detail, 1, 300) AS detail FROM collector_runs ORDER BY started_at DESC LIMIT 8`);
  }
  // What the transcoder did per day, as our own records say (prod first): R2 container time, jobs, backfills
  for (const suffix of ['', '-stage', '-qa']) {
    const db = 'al-ummah-now-search' + suffix;
    log('');
    log(`## ${db}: R2 container time per day (delivery_cost_daily, written by api-videos)`);
    await select(db, `SELECT day, metric, ROUND(value / 3600.0, 1) AS hours FROM delivery_cost_daily WHERE provider = 'r2' AND day >= '${from}' ORDER BY day, metric`);
    log('');
    log(`## ${db}: media_jobs by start day (one row per video: its latest attempt)`);
    await select(db, `SELECT substr(COALESCE(started_at, queued_at), 1, 10) AS day, status, COALESCE(reason, '') AS reason, COUNT(*) AS videos, SUM(attempts) AS attempts, ROUND(SUM(container_seconds) / 3600.0, 1) AS container_h, ROUND(SUM(duration_seconds) / 3600.0, 1) AS media_h, MAX(attempts) AS max_attempts FROM media_jobs WHERE COALESCE(started_at, queued_at) >= '${from}' GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`);
    log('');
    log(`## ${db}: media_jobs most attempts`);
    await select(db, `SELECT status, attempts, queued_at, started_at, ready_at, failed_at, container_seconds, ROUND(duration_seconds) AS duration_s, substr(COALESCE(error, ''), 1, 80) AS error FROM media_jobs WHERE updated_at >= '${from}' ORDER BY attempts DESC, container_seconds DESC LIMIT 15`);
    log('');
    log(`## ${db}: admin_jobs per day and kind`);
    await select(db, `SELECT substr(created_at, 1, 10) AS day, kind, status, COUNT(*) AS jobs, SUM(attempts) AS attempts FROM admin_jobs WHERE created_at >= '${from}' GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`);
    log('');
    log(`## ${db}: R2 verification runs per day (media_r2_verified)`);
    await select(db, `SELECT substr(verified_at, 1, 10) AS day, COUNT(*) AS videos, COUNT(DISTINCT run_id) AS runs FROM media_r2_verified WHERE verified_at >= '${from}' GROUP BY 1 ORDER BY 1`);
    log('');
    log(`## ${db}: videos created per day`);
    await select(db, `SELECT date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS videos, SUM(is_deleted) AS deleted FROM content_ownership WHERE kind = 'video' AND created_at >= (strftime('%s', '${from}') * 1000) GROUP BY 1 ORDER BY 1`);
  }
  for (const suffix of ['', '-stage', '-qa']) {
    const db = 'al-ummah-now-reports' + suffix;
    log('');
    log(`## ${db}: ai_usage_daily this month (our own estimate, written per call)`);
    await select(db, `SELECT day, feature, model, calls, ROUND(neurons) AS neurons, ROUND(usd, 4) AS usd FROM ai_usage_daily WHERE day >= '${monthStart}' ORDER BY day, feature, model`);
  }
}
