'use client';

/**
 * The account's viewer blocks (api-videos /api/blocked-channels, wiki AUN-VIEWER-BLOCKS):
 * - GET    /api/blocked-channels[?details=true]
 * - POST   /api/blocked-channels            { kind, id } → { added, unsubscribed }
 * - POST   /api/blocked-channels/merge      { items: [{ kind, id }] }
 * - DELETE /api/blocked-channels/:kind/:id[?resubscribe=me,<channelId>]
 * - POST   /api/blocked-channels/details    { items: [{ kind, id }] } names, no sign-in (a signed-out device's list)
 */
import { logger } from '@/lib/logger-client';
import { getApiUrl } from '@/lib/runtime-config';
import { getClientAuthHeaders } from '@/lib/auth/client-token';
import { blockNames, type BlockEntry, type BlockKind } from './store';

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

/** `unsubscribed`: the identities the block unsubscribed from the channel (`me`, or the viewer's channel ids), for Undo */
export type BlockResult = { ok: true; unsubscribed: string[] } | { ok: false; error: 'limit' | 'failed' };

function toEntry(item: ServerItem, lang?: string): DetailedBlockEntry {
  const name = (lang && item.displayNameLocalized?.[lang]) || item.displayName || undefined;
  const names = item.displayName || item.displayNameLocalized ? blockNames(item.displayName, item.displayNameLocalized) : {};
  return {
    kind: item.kind,
    id: item.id,
    blockedAt: item.blockedAt,
    ...(name ? { name } : {}),
    ...(Object.keys(names).length ? { names } : {}),
    ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}),
  };
}

/** Most entries one details call reads (api MAX_DETAILS_ITEMS). */
const DETAILS_BATCH = 100;

/**
 * Names (in `lang`, and in every language) and avatars for a signed-out device's list, read from the public
 * channel and profile data; null when they couldn't be read (the list then shows the names it was saved with).
 */
export async function fetchBlockDetails(entries: BlockEntry[], lang: string): Promise<DetailedBlockEntry[] | null> {
  try {
    const out: DetailedBlockEntry[] = [];
    for (let i = 0; i < entries.length; i += DETAILS_BATCH) {
      const batch = entries.slice(i, i + DETAILS_BATCH);
      const response = await fetch(`${getApiUrl()}/api/blocked-channels/details`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: batch.map(({ kind, id }) => ({ kind, id })) }),
      });
      if (!response.ok) {
        logger.warn('[ViewerBlocks] Details failed', { status: response.status, count: batch.length });
        return null;
      }
      const body = (await response.json()) as { items?: Omit<ServerItem, 'blockedAt'>[] };
      const blockedAt = new Map(batch.map((e) => [`${e.kind}:${e.id}`, e.blockedAt]));
      for (const item of body.items ?? []) out.push(toEntry({ ...item, blockedAt: blockedAt.get(`${item.kind}:${item.id}`) ?? '' }, lang));
    }
    return out;
  } catch (error) {
    logger.warn('[ViewerBlocks] Details error', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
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
    const body = (await response.json().catch(() => null)) as { unsubscribed?: unknown } | null;
    const unsubscribed = Array.isArray(body?.unsubscribed) ? body.unsubscribed.filter((v): v is string => typeof v === 'string') : [];
    return { ok: true, unsubscribed };
  } catch (error) {
    logger.warn('[ViewerBlocks] Block error', { kind, id, error: error instanceof Error ? error.message : String(error) });
    return { ok: false, error: 'failed' };
  }
}

/** `resubscribe`: Undo right after a block subscribes these identities again (the block's `unsubscribed`). */
export async function removeBlock(kind: BlockKind, id: string, resubscribe: string[] = []): Promise<boolean> {
  try {
    const query = resubscribe.length ? `?resubscribe=${encodeURIComponent(resubscribe.join(','))}` : '';
    const response = await send(`/${kind}/${encodeURIComponent(id)}${query}`, { method: 'DELETE' });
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
