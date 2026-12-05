import { createHash } from 'node:crypto';
import { envOf, isAlUmmah } from './usage-report.ts';

// These endpoints are read-only. Never print raw API responses or request URLs.
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const api = 'https://api.cloudflare.com/client/v4';
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const now = new Date().toISOString();
const lookback = new Date(Date.parse(now) - 30 * 86400_000).toISOString().slice(0, 10);
const tomorrow = new Date(Date.parse(now) + 86400_000).toISOString().slice(0, 10);
const month = now.slice(0, 7) + '-01T00:00:00.000Z';

async function report(label, start, end) {
  const query = `query($account:String!,$start:Time!,$end:Time!){
    viewer { accounts(filter:{accountTag:$account}) {
      workersInvocationsAdaptive(limit:10000,filter:{datetime_geq:$start,datetime_lt:$end}) {
        dimensions { scriptName } sum { requests }
      }
    } }
  }`;
  const response = await fetch(`${api}/graphql`, {
    method: 'POST', headers, body: JSON.stringify({ query, variables: { account, start, end } }),
  });
  const body = await response.json();
  const rows = body.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (!response.ok || body.errors?.length || !Array.isArray(rows) || rows.length >= 10000) {
    throw new ReportError(`Incomplete Workers analytics (HTTP ${response.status})`);
  }
  console.log(`## ${label} (${start} to ${end})\n`);
  const total = rows.reduce((sum, row) => sum + row.sum.requests, 0);
  const unattributed = rows.filter((row) => !row.dimensions.scriptName || row.dimensions.scriptName === '__unknown__')
    .reduce((sum, row) => sum + row.sum.requests, 0);
  const project = rows.filter((row) => isAlUmmah(row.dimensions.scriptName ?? ''))
    .reduce((sum, row) => sum + row.sum.requests, 0);
  console.log(`Total invocations: ${total}. Al Ummah Now script names: ${project}. Other projects: ${total - project - unattributed}. Unattributed: ${unattributed}.\n`);
  const envTotals = new Map();
  for (const row of rows) {
    const script = row.dimensions.scriptName ?? '';
    if (!isAlUmmah(script)) continue;
    const env = envOf(script);
    envTotals.set(env, (envTotals.get(env) ?? 0) + row.sum.requests);
  }
  for (const [env, count] of envTotals) console.log(`Al Ummah Now ${env}: ${count} invocations.`);
  console.log();
  console.log('| Script | Requests |\n|---|---:|');
  for (const row of rows.sort((a, b) => b.sum.requests - a.sum.requests).slice(0, 40)) {
    const script = row.dimensions.scriptName;
    const name = !script || script === '__unknown__' ? '(unattributed)' : isAlUmmah(script)
      ? script.split(account).join('[redacted]').replace(/[^a-zA-Z0-9_.()/ -]/g, '?')
      : `Other project ${createHash('sha256').update(account).update(script).digest('hex').slice(0, 10)}`;
    console.log(`| ${name} | ${row.sum.requests} |`);
  }
  console.log();
}

async function sampleQa() {
  const known = new Set(['/health', '/ws', '/broadcast', '/stats', '/internal/ws-ticket', '/api/auth/session', '/session', '/authorize', '/token', '/.well-known/oauth-authorization-server', '/']);
  for (const script of ['al-ummah-now-comms-qa', 'al-ummah-now-auth-qa']) {
    const to = Date.parse(now);
    const response = await fetch(`${api}/accounts/${account}/workers/observability/telemetry/query`, {
      method: 'POST', headers, body: JSON.stringify({
        queryId: `account-workers-${script}`, timeframe: { from: to - 30 * 60_000, to },
        view: 'events', limit: 1000,
        parameters: { datasets: ['cloudflare-workers'], filters: [{ key: '$workers.scriptName', operation: 'eq', type: 'string', value: script }] },
      }),
    });
    if (!response.ok) {
      console.log(`QA telemetry for ${script} unavailable (HTTP ${response.status})`);
      continue;
    }
    const body = await response.json();
    const events = body.result?.events?.events ?? [];
    const counts = new Map();
    const seen = new Set();
    for (const event of events) {
      const worker = event.$workers ?? event.source?.$workers;
      const request = worker?.event?.request ?? event.source?.request;
      const status = Number(worker?.event?.response?.status ?? event.source?.response?.status ?? 0);
      if (!request?.url || seen.has(worker?.requestId)) continue;
      if (worker?.requestId) seen.add(worker.requestId);
      const path = new URL(request.url).pathname;
      const route = known.has(path) ? path : path.startsWith('/presence/') ? '/presence/:userId' : '(other)';
      const agent = String(request.headers?.['user-agent'] ?? '');
      const client = /playwright|headless/i.test(agent) ? 'headless' : /Mozilla/i.test(agent) ? 'browser' : agent ? 'other' : 'no user agent';
      const key = `${route} | ${status || 'unknown'} | ${client}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    console.log(`## ${script}, recent request sample\n\n| Path | Status | Client | Sample count |\n|---|---:|---|---:|`);
    for (const [key, value] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`| ${key} | ${value} |`);
    if (!counts.size) console.log('No request metadata in the sampled events.');
    console.log();
  }
}

async function collectorStatus() {
  // Read metadata written by the deployed collector. Never retrieve encrypted credential rows.
  const database = 'af54e39e-6faa-4923-bba3-8dd7b3e58cf7';
  const response = await fetch(`${api}/accounts/${account}/d1/database/${database}/query`, {
    method: 'POST', headers,
    body: JSON.stringify({ sql: "SELECT key, value FROM cost_settings WHERE key IN ('collector', 'account_usage')" }),
  });
  if (!response.ok) {
    console.log(`Deployed cost collector metadata unavailable (HTTP ${response.status})`);
    return;
  }
  const rows = (await response.json()).result?.[0]?.results ?? [];
  const collector = JSON.parse(rows.find((row) => row.key === 'collector')?.value ?? '{}');
  const billing = JSON.parse(rows.find((row) => row.key === 'account_usage')?.value ?? '{}');
  const source = ['admin', 'release', 'none'].includes(collector.tokenSource) ? collector.tokenSource : 'unknown';
  const access = ['ok', 'no_billing_read', 'unavailable'].includes(billing.access) ? billing.access : 'unknown';
  const at = Number.isFinite(Date.parse(billing.at)) ? new Date(billing.at).toISOString() : 'unknown';
  console.log(`Deployed cost collector: token source ${source}, last V2 access ${access}, tested at ${at}.`);
}

class ReportError extends Error {}

async function main() {
  if (!token || !account) throw new ReportError('Missing Cloudflare credentials');
  await report('Account Workers invocations, calendar month', month, now);
  await sampleQa().catch(() => console.log('QA telemetry unavailable'));
  const { BILLING_START: suppliedStart, BILLING_END: suppliedEnd } = process.env;
  if (suppliedStart || suppliedEnd) {
    if (![suppliedStart, suppliedEnd].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') && Number.isFinite(Date.parse(value)))) {
      throw new ReportError('Provide both billing dates in YYYY-MM-DD format');
    }
    const start = new Date(suppliedStart).toISOString();
    const end = new Date(suppliedEnd).toISOString();
    if (start >= end || start >= now) throw new ReportError('Billing dates are out of order or in the future');
    await report(`Account Workers invocations, supplied billing period ending ${end}`, start, end < now ? end : now);
  }
  await collectorStatus().catch(() => console.log('Deployed cost collector metadata unavailable'));
  const v1 = await fetch(`${api}/accounts/${account}/billable-usage`, { headers });
  console.log(`Workflow credential V1 Billable Usage: HTTP ${v1.status}.`);
  const response = await fetch(`${api}/accounts/${account}/billable/usage`, {
    method: 'POST', headers, body: JSON.stringify({
      Metric: 'cost', Granularity: 'DAILY', TimePeriod: { From: `${lookback}T00:00:00Z`, To: `${tomorrow}T00:00:00Z` },
    }),
  });
  console.log(`Workflow credential V2 Billable Usage: HTTP ${response.status}.`);
  if (!response.ok) throw new ReportError(`Billable Usage unavailable (HTTP ${response.status})`);
  const body = await response.json();
  const rows = Array.isArray(body) ? body : body.result;
  if (!Array.isArray(rows)) throw new ReportError('Unexpected Billable Usage response');
  const workers = rows.filter((row) => /workers?/i.test(row.x_ProductFamilyName ?? row.x_BillableMetricName ?? '') && row.BillingPeriodStart && row.BillingPeriodEnd);
  const periods = new Map(workers.filter((row) => /^workers (standard )?requests$/i.test(row.x_BillableMetricName ?? ''))
    .map((row) => [row.BillingPeriodStart, row.BillingPeriodEnd]));
  const current = [...periods].find(([start, end]) => Date.parse(start) <= Date.parse(now) && Date.parse(end) > Date.parse(now));
  if (!current) throw new ReportError('No active Workers billing period in Billable Usage');
  const [start, end] = current.map((date) => new Date(date).toISOString());
  console.log(`Workers billing period: ${start} to ${end}\n`);
  await report('Account Workers invocations, billing period to date', start, now);
  const usage = new Map();
  for (const row of workers.filter((row) => new Date(row.BillingPeriodStart).toISOString() === start)) {
    const name = String(row.x_BillableMetricName ?? '').split(account).join('[redacted]').replace(/[^a-zA-Z0-9_.()/ -]/g, '?');
    usage.set(name, (usage.get(name) ?? 0) + Number(row.ConsumedQuantity));
  }
  console.log('| Billing metric | Consumed |\n|---|---:|');
  for (const [name, quantity] of usage) console.log(`| ${name} | ${quantity} |`);
}

try {
  await main();
} catch (error) {
  // Fetch/JSON errors can include request details or response contents.
  console.error(error instanceof ReportError ? error.message : 'Cloudflare request could not be completed');
  process.exitCode = 1;
}
