'use server';

import { fetchAdmin, toResult } from './request';
import type { ReleaseCopy, ReleaseNotesPage } from '@/lib/release-notes/model';

export async function readReleaseNotes(params: Record<string, string>) {
  const query = new URLSearchParams(params);
  return toResult(() => fetchAdmin<ReleaseNotesPage>(`/api/release-notes?${query}`));
}

export async function checkReleaseNotes() {
  return toResult(() => fetchAdmin<{ queued: boolean }>('/api/release-notes/check', { method: 'POST' }));
}

export async function saveReleaseCopy(key: { repo: string; tag: string; product: string }, copy: ReleaseCopy) {
  return toResult(() => fetchAdmin<ReleaseCopy>('/api/release-notes/copy', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...key, ...copy }),
  }));
}
