'use server';

/** Women blurred (admin-api /api/blur-corrections): what the check found, what people say is wrong, and what the team decides. */
import { AdminApiError } from './errors';
import { fetchAdmin, navigateForPasskey } from './request';
import type { BlurCaseRow, BlurCaseView, BlurDecision, BlurFileList, BlurFileRow, BlurKind, BlurLook, BlurMark, BlurOverview, BlurResult } from './blur-women-types';

const BASE = '/api/blur-corrections';
const item = (id: string) => `${BASE}/${encodeURIComponent(id)}`;
const query = (values: Record<string, string | number | undefined>) => new URLSearchParams(Object.entries(values).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]])));

async function post<T>(path: string, body: unknown = {}): Promise<BlurResult<T>> {
  try {
    return { ok: true, data: await fetchAdmin<T>(path, { method: 'POST', body: JSON.stringify(body) }) };
  } catch (error) {
    await navigateForPasskey(error);
    if (!(error instanceof AdminApiError)) return { ok: false, status: 500, reason: null };
    return { ok: false, status: error.status, reason: typeof error.body?.reason === 'string' ? error.body.reason : null };
  }
}

/** Null: the switch is off. */
export async function getBlurOverview(): Promise<BlurOverview | null> {
  try {
    return await fetchAdmin(`${BASE}/overview`);
  } catch (error) {
    if (error instanceof AdminApiError && error.body?.reason === 'off') return null;
    throw error;
  }
}
export async function listBlurCases(q: { status: 'open' | 'decided'; cursor?: string; limit: number }): Promise<{ items: BlurCaseRow[]; cursor: string | null; withheld?: boolean }> {
  return fetchAdmin(`${BASE}?${query(q)}`);
}
export async function listBlurFiles(q: { list: BlurFileList; limit: number; cursor?: string }): Promise<{ items: BlurFileRow[]; total: number; cursor: string | null; withheld?: boolean }> {
  return fetchAdmin(`${BASE}/files?${query(q)}`);
}
export async function getBlurCase(id: string): Promise<BlurCaseView> {
  return fetchAdmin(item(id));
}
/** The case of any picture or video. */
export async function openBlurCase(kind: BlurKind, subject: string): Promise<BlurResult<{ id: string }>> {
  return post(BASE, { kind, subject });
}
/** The clear picture or video. Who looked is written down first. */
export async function lookAtBlurCase(id: string): Promise<BlurResult<BlurLook>> {
  return post(`${item(id)}/look`);
}
/** `version`: the case as the person saw it; one that changed since then is refused (`changed`). */
export async function decideBlurCase(id: string, body: { decision: BlurDecision; version: number; people?: { people: { n: number; show: boolean }[]; marks: BlurMark[] } }): Promise<BlurResult<unknown>> {
  return post(`${item(id)}/decision`, body);
}
export async function undoBlurCase(id: string, version: number): Promise<BlurResult<unknown>> {
  return post(`${item(id)}/undo`, { version });
}
/** A check that was given up. `long`: it stays too long for the monthly limit. `nothing`: it was not given up, or is in line already. */
export async function tryBlurCheckAgain(kind: BlurKind, subject: string): Promise<BlurResult<{ now: 'waiting' | 'long' | 'nothing' }>> {
  return post(`${BASE}/again`, { kind, subject });
}
