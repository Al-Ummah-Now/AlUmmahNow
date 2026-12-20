'use server';

/**
 * The Imports view (wiki TOOLS-ADMIN TA-8) over admin-api /api/admin/import/* (imports:manage): Admin
 * Tools batches, a page of a batch's files with what became of each, and the file a video came from.
 * Reads throw; the pages show an error.
 */
import type { AdminImportBatch, AdminImportItem, AdminImportItemStatus, ImportItemState } from '@al-ummah/shared-types';
import { fetchAdmin } from './request';

const BASE = '/api/admin/import';
const enc = encodeURIComponent;

export interface ImportBatchPage {
  batch: AdminImportBatch;
  items: AdminImportItem[];
  total: number;
  page: number;
  pageSize: number;
  counts: Partial<Record<ImportItemState, number>>;
  state?: ImportItemState;
  /** Per item id; null when api-videos could not be read */
  statuses: Record<string, AdminImportItemStatus> | null;
}

/** A page of batches, newest first; `more` when another page follows. */
export async function listImportBatches(channelId?: string, page: { limit?: number; offset?: number } = {}): Promise<{ batches: AdminImportBatch[]; more: boolean }> {
  const query = new URLSearchParams();
  if (channelId) query.set('channelId', channelId);
  if (page.limit) query.set('limit', String(page.limit));
  if (page.offset) query.set('offset', String(page.offset));
  const res = await fetchAdmin<{ batches: AdminImportBatch[]; more?: boolean }>(`${BASE}/batches${query.size ? `?${query}` : ''}`);
  return { batches: res.batches, more: res.more === true };
}

export async function getImportBatchPage(id: string, page: number, state?: ImportItemState, pageSize?: number): Promise<ImportBatchPage> {
  return fetchAdmin(`${BASE}/batches/${enc(id)}?page=${page}${state ? `&state=${state}` : ''}${pageSize ? `&pageSize=${pageSize}` : ''}`);
}

/** The file a video was imported from and its page in the batch; null when none was. */
export async function findImportByVideo(videoId: string, pageSize?: number): Promise<{ item: AdminImportItem; page: number } | null> {
  try {
    return await fetchAdmin(`${BASE}/items/by-video/${enc(videoId)}${pageSize ? `?pageSize=${pageSize}` : ''}`);
  } catch (error) {
    if ((error as { status?: number })?.status === 404) return null;
    throw error;
  }
}
