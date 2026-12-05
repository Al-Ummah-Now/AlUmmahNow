// Both endpoints are read-only. Never print raw API responses or request URLs.
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const api = 'https://api.cloudflare.com/client/v4';
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const now = new Date().toISOString();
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
    throw new Error(`Incomplete Workers analytics (HTTP ${response.status})`);
  }
  console.log(`## ${label} (${start} to ${end})\n`);
  console.log(`Total invocations: ${rows.reduce((sum, row) => sum + row.sum.requests, 0)}\n`);
  console.log('| Script | Requests |\n|---|---:|');
  for (const row of rows.sort((a, b) => b.sum.requests - a.sum.requests).slice(0, 40)) {
    const name = (row.dimensions.scriptName || '(unattributed)').replace(/[^a-zA-Z0-9_.()/ -]/g, '?');
    console.log(`| ${name} | ${row.sum.requests} |`);
  }
  console.log();
}

async function main() {
  if (!token || !account) throw new Error('Missing Cloudflare credentials');
  await report('Account Workers invocations, calendar month', month, now);
  const response = await fetch(`${api}/accounts/${account}/billable-usage`, { headers });
  if (!response.ok) throw new Error(`Billable Usage unavailable (HTTP ${response.status})`);
  const body = await response.json();
  const rows = Array.isArray(body) ? body : body.result;
  if (!Array.isArray(rows)) throw new Error('Unexpected Billable Usage response');
  const workers = rows.filter((row) => /workers/i.test(row.ServiceFamilyName ?? '') && row.BillingPeriodStart && row.BillingPeriodEnd);
  const periods = new Map(workers.map((row) => [row.BillingPeriodStart, row.BillingPeriodEnd]));
  const current = [...periods].find(([start, end]) => Date.parse(start) <= Date.parse(now) && Date.parse(end) > Date.parse(now));
  if (!current) throw new Error('No active Workers billing period in Billable Usage');
  const [start, end] = current.map((date) => new Date(date).toISOString());
  console.log(`Workers billing period: ${start} to ${end}\n`);
  await report('Account Workers invocations, billing period to date', start, now);
  console.log('| Billable Usage service | Unit | Consumed | Pricing quantity |\n|---|---|---:|---:|');
  const latest = new Map();
  for (const row of workers.filter((row) => new Date(row.BillingPeriodStart).toISOString() === start)) {
    const key = JSON.stringify([row.ServiceName, row.ConsumedUnit, row.ZoneId, row.SkuId]);
    if (!latest.has(key) || latest.get(key).ChargePeriodEnd < row.ChargePeriodEnd) latest.set(key, row);
  }
  for (const row of latest.values()) {
    const safe = (value) => String(value ?? '').replace(/[^a-zA-Z0-9_.()/ -]/g, '?');
    console.log(`| ${safe(row.ServiceName)} | ${safe(row.ConsumedUnit)} | ${Number(row.ConsumedQuantity)} | ${Number(row.CumulatedPricingQuantity)} |`);
  }
}

try {
  await main();
} catch (error) {
  // Fetch/JSON errors can include request details or response contents.
  console.error(error.constructor === Error ? error.message : 'Cloudflare request could not be completed');
  process.exitCode = 1;
}
