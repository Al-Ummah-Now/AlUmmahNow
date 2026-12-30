'use server';

/**
 * The Costs page (COST-1): the dashboard (ops:read) and its changes through admin-api /api/costs.
 * Connections and alert settings need ops:manage (super admins); everyone who opens the page
 * manages their own alert emails. A key passes through here once, to admin-api, which seals it:
 * it is never logged, returned or kept.
 */
import type { CostAccessCredential, CostJobKind, CostJobProgress, CostRateKey, CostRatesView, DatabaseLocation, ScheduledRateChange } from '@al-ummah/shared-types';
import type { ActionResult } from './errors';
import { fetchAdmin, toResult } from './request';
import type { CostAlertKind, CostAlertSettings, CostCredentialResult, CostDatabases, CostPlanKey, CostPlanState, CostProvider, CostSubscription, CostsDashboard, FixedCost, FixedCostInput } from './costs-types';

const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
const credentialPath = (provider: CostProvider, test = false) => `/api/costs/credentials/${encodeURIComponent(provider)}${test ? '/test' : ''}`;

/** The one admin-set monthly budget (Costs → Alert settings, #1427); null while unset. */
export async function getMonthlyBudget(): Promise<number | null> {
  return (await fetchAdmin<{ budgetUsd: number | null }>('/api/costs/budget')).budgetUsd;
}

/** The vendor and Cloudflare rates every estimate uses (ops:read or media:manage). */
export async function getCostRates(): Promise<CostRatesView> {
  return fetchAdmin<CostRatesView>('/api/costs/rates');
}

/** Replaces the admin-managed rates: immediate overrides and scheduled changes (ops:manage; audited by admin-api). */
export async function saveCostRates(input: { overrides: Partial<Record<CostRateKey, number>>; scheduled: ScheduledRateChange[] }): Promise<ActionResult<CostRatesView>> {
  return toResult(() => fetchAdmin<CostRatesView>('/api/costs/rates', json('PUT', input)));
}

export async function getCostsDashboard(): Promise<CostsDashboard> {
  return fetchAdmin<CostsDashboard>('/api/costs');
}

/** Stores the key (replacing any) and tests it. */
export async function saveCostCredential(provider: CostProvider, value: string): Promise<ActionResult<CostCredentialResult>> {
  return toResult(() => fetchAdmin<CostCredentialResult>(credentialPath(provider), json('PUT', { value })));
}

export async function testCostCredential(provider: CostProvider): Promise<ActionResult<CostCredentialResult>> {
  return toResult(() => fetchAdmin<CostCredentialResult>(credentialPath(provider, true), { method: 'POST' }));
}

/** "Check again" after a refused token: queues an hourly collection and re-tests the admin token. */
export async function checkCostCollector(): Promise<ActionResult<{ queued: boolean; tested: boolean }>> {
  return toResult(() => fetchAdmin<{ queued: boolean; tested: boolean }>('/api/costs/collector/check', { method: 'POST' }));
}

/** The collector runs asked for in the last day, with their progress (polled while one is under way). */
export async function getCostJobs(): Promise<ActionResult<CostJobProgress[]>> {
  return toResult(() => fetchAdmin<CostJobProgress[]>('/api/costs/jobs'));
}

/** "Run now": queues one collector job, or hands back the run already under way. */
export async function runCostJob(job: CostJobKind): Promise<ActionResult<{ progress: CostJobProgress; reused: boolean }>> {
  return toResult(() => fetchAdmin<{ progress: CostJobProgress; reused: boolean }>(`/api/costs/jobs/${encodeURIComponent(job)}/run`, { method: 'POST' }));
}

/** "Read again now": queues the jobs that read a credential's no-access days again. */
export async function readCostDaysAgain(credential: CostAccessCredential): Promise<ActionResult<{ runs: CostJobProgress[]; reused: boolean }>> {
  return toResult(() => fetchAdmin<{ runs: CostJobProgress[]; reused: boolean }>(`/api/costs/access/${encodeURIComponent(credential)}/read-again`, { method: 'POST' }));
}

export async function removeCostCredential(provider: CostProvider): Promise<ActionResult<{ provider: CostProvider; set: false }>> {
  return toResult(() => fetchAdmin<{ provider: CostProvider; set: false }>(credentialPath(provider), { method: 'DELETE' }));
}

export async function saveCostSettings(settings: CostAlertSettings): Promise<ActionResult<CostAlertSettings>> {
  return toResult(() => fetchAdmin<CostAlertSettings>('/api/costs/settings', json('PUT', settings)));
}

/** Which paid plans the account is on (super admins); null hands a plan back to what the collector read. */
export async function saveCostPlans(plans: Partial<Record<CostPlanKey, boolean | null>>): Promise<ActionResult<Record<CostPlanKey, CostPlanState>>> {
  return toResult(() => fetchAdmin<Record<CostPlanKey, CostPlanState>>('/api/costs/plans', json('PUT', plans)));
}

export async function saveMyCostAlerts(kinds: CostAlertKind[], locale: 'en' | 'ar'): Promise<ActionResult<CostSubscription>> {
  return toResult(() => fetchAdmin<CostSubscription>('/api/costs/subscriptions/me', json('PUT', { kinds, locale })));
}

/** D1 capacity (wiki AUN-D1-SCALING D1-1): every database against the limits, the account total and the capacity rules. */
export async function getCostDatabases(): Promise<CostDatabases> {
  return fetchAdmin<CostDatabases>('/api/costs/databases');
}

/** Where each database really runs: read when the page opens, nothing stored. */
export async function getDatabaseLocations(): Promise<DatabaseLocation[]> {
  return (await fetchAdmin<{ locations: DatabaseLocation[] }>('/api/costs/databases/locations')).locations;
}

/** The limits the capacity alerts judge against, in whole GB (ops:manage). */
export async function saveD1Limits(maxDbGb: number, accountGb: number): Promise<ActionResult<{ maxDbBytes: number; accountBytes: number }>> {
  return toResult(() => fetchAdmin<{ maxDbBytes: number; accountBytes: number }>('/api/costs/d1-limits', json('PUT', { maxDbGb, accountGb })));
}

/** One capacity rule's value and switch (admin-api PUT /api/ops/thresholds/:id, ops:manage, audited). */
export async function saveCapacityRule(id: string, value: number, enabled: boolean): Promise<ActionResult<{ id: string }>> {
  return toResult(() => fetchAdmin<{ id: string }>(`/api/ops/thresholds/${encodeURIComponent(id)}`, json('PUT', { value, enabled })));
}

/** Adds a fixed or other cost (id null) or changes one (ops:manage; audited by admin-api). */
export async function saveFixedCost(id: string | null, input: FixedCostInput): Promise<ActionResult<FixedCost>> {
  return toResult(() => (id ? fetchAdmin<FixedCost>(`/api/costs/fixed/${encodeURIComponent(id)}`, json('PUT', input)) : fetchAdmin<FixedCost>('/api/costs/fixed', json('POST', input))));
}

export async function removeFixedCost(id: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin<unknown>(`/api/costs/fixed/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}
