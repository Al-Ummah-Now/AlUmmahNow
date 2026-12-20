'use server';

/**
 * Channel page › Transcribe videos without captions (admin-api /api/content/channels/:id/transcribe-missing):
 * super admins only, checked there; a start and a retry are audited.
 */
import type { BulkTranscribePreview, BulkTranscribeRun } from '@al-ummah/shared-types';
import { AdminApiError, type ActionResult } from './errors';
import { fetchAdmin, toResult } from './request';

const base = (channelId: string) => `/api/content/channels/${encodeURIComponent(channelId)}/transcribe-missing`;

/** The channel's last run (or null); `off` while transcription is switched off: the card is not there at all. */
export async function getTranscribeRun(channelId: string): Promise<{ off: boolean; run: BulkTranscribeRun | null }> {
  try {
    const { run } = await fetchAdmin<{ run: BulkTranscribeRun | null }>(base(channelId));
    return { off: false, run };
  } catch (error) {
    if (error instanceof AdminApiError && error.code === 'feature_off') return { off: true, run: null };
    throw error;
  }
}

export async function readTranscribeRun(channelId: string, jobId: string, offset: number): Promise<ActionResult<{ run: BulkTranscribeRun | null }>> {
  return toResult(() => fetchAdmin<{ run: BulkTranscribeRun | null }>(`${base(channelId)}?${new URLSearchParams({ jobId, offset: String(offset) })}`));
}

export async function previewTranscribe(channelId: string, cursor: string | null): Promise<ActionResult<{ preview: BulkTranscribePreview }>> {
  return toResult(() => fetchAdmin<{ preview: BulkTranscribePreview }>(`${base(channelId)}/preview${cursor ? `?${new URLSearchParams({ cursor })}` : ''}`));
}

export async function startTranscribe(channelId: string, input: { operationId: string; language: string; videoIds: string[] }): Promise<ActionResult<{ run: BulkTranscribeRun; existing: boolean }>> {
  return toResult(() => fetchAdmin<{ run: BulkTranscribeRun; existing: boolean }>(base(channelId), { method: 'POST', body: JSON.stringify(input) }));
}

export async function retryTranscribe(channelId: string, jobId: string): Promise<ActionResult<{ run: BulkTranscribeRun }>> {
  return toResult(() => fetchAdmin<{ run: BulkTranscribeRun }>(`${base(channelId)}/${encodeURIComponent(jobId)}/retry`, { method: 'POST' }));
}
