'use client';

/**
 * The account's viewer blocks (api-videos /api/blocked-channels, wiki AUN-VIEWER-BLOCKS):
 * - GET    /api/blocked-channels[?details=true]
 * - POST   /api/blocked-channels            { kind, id }
 * - POST   /api/blocked-channels/merge      { items: [{ kind, id }] }
 * - DELETE /api/blocked-channels/:kind/:id
 */
import { logger } from '@/lib/logger-client';
import { getApiUrl } from '@/lib/runtime-config';
import { getClientAuthHeaders } from '@/lib/auth/client-token';
import type { BlockEntry, BlockKind } from './store';

interface ServerItem {
  kind: BlockKind;
  id: string;
  blockedAt: string;
  displayName?: string;
  displayNameLocalized?: Record<string, string>;
  avatarUrl?: string;
}

export interface DetailedBlockEntry extends BlockEntry {
  avatarUrl?: string;
}

export type BlockResult = { ok: true } | { ok: false; error: 'limit' | 'failed' };

function toEntry(item: ServerItem, lang?: string): DetailedBlockEntry {
  const name = (lang && item.displayNameLocalized?.[lang]) || item.displayName || undefined;
  return { kind: item.kind, id: item.id, blockedAt: item.blockedAt, ...(name ? { name } : {}), ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}) };
}

async function send(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(await getClientAuthHeaders()) };
  if (init.body) headers['Content-Type'] = 'application/json';
  return fetch(`${getApiUrl()}/api/blocked-channels${path}`, { ...init, headers });
}

/** The account's list, newest first; null when it couldn't be read. */
export async function fetchBlocks(opts: { details?: boolean; lang?: string } = {}): Promise<DetailedBlockEntry[] | null> {
  try {
    const response = await send(opts.details ? '?details=true' : '');
    if (!response.ok) {
      logger.warn('[ViewerBlocks] List failed', { status: response.status });
      return null;
    }
    const body = (await response.json()) as { items?: ServerItem[] };
    return (body.items ?? []).map((item) => toEntry(item, opts.lang));
  } catch (error) {
    logger.warn('[ViewerBlocks] List error', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

export async function addBlock(kind: BlockKind, id: string): Promise<BlockResult> {
  try {
    const response = await send('', { method: 'POST', body: JSON.stringify({ kind, id }) });
    if (response.status === 409) return { ok: false, error: 'limit' };
    if (!response.ok) {
      logger.warn('[ViewerBlocks] Block failed', { kind, id, status: response.status });
      return { ok: false, error: 'failed' };
    }
    return { ok: true };
  } catch (error) {
    logger.warn('[ViewerBlocks] Block error', { kind, id, error: error instanceof Error ? error.message : String(error) });
    return { ok: false, error: 'failed' };
  }
}

export async function removeBlock(kind: BlockKind, id: string): Promise<boolean> {
  try {
    const response = await send(`/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!response.ok) logger.warn('[ViewerBlocks] Unblock failed', { kind, id, status: response.status });
    return response.ok;
  } catch (error) {
    logger.warn('[ViewerBlocks] Unblock error', { kind, id, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** Adds a signed-out device's list to the account; answers the account's whole list, or null on failure. */
export async function mergeBlocks(entries: BlockEntry[]): Promise<BlockEntry[] | null> {
  try {
    const response = await send('/merge', { method: 'POST', body: JSON.stringify({ items: entries.map(({ kind, id }) => ({ kind, id })) }) });
    if (!response.ok) {
      logger.warn('[ViewerBlocks] Merge failed', { status: response.status, count: entries.length });
      return null;
    }
    const body = (await response.json()) as { items?: ServerItem[] };
    return (body.items ?? []).map((item) => toEntry(item));
  } catch (error) {
    logger.warn('[ViewerBlocks] Merge error', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
