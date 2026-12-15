/**
 * Viewer blocks on this device (wiki AUN-VIEWER-BLOCKS). Signed out, the list lives here only and is
 * merged into the account at sign-in; signed in, the account's list (api-videos /api/blocked-channels)
 * is cached here so a reload hides blocked channels before the list is read again.
 *
 * Pure helpers: the provider (components/viewer-blocks/ViewerBlocksProvider) owns the state.
 */

export type BlockKind = 'channel' | 'user';

export interface BlockEntry {
  kind: BlockKind;
  id: string;
  /** The name shown in Settings and in the toast; the account's list reads it again from the server */
  name?: string;
  blockedAt: string;
}

/** Most entries a device keeps signed out (the account keeps as many: api MAX_VIEWER_BLOCKS). */
export const MAX_LOCAL_BLOCKS = 500;

export const GUEST_STORAGE_KEY = 'aun:viewer-blocks:v1';
export const accountStorageKey = (userId: string): string => `aun:viewer-blocks:account:${userId}`;

const TARGET_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function entryKey(kind: BlockKind, id: string): string {
  return `${kind}:${id}`;
}

export function isValidEntry(value: unknown): value is BlockEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (v.kind === 'channel' || v.kind === 'user') && typeof v.id === 'string' && TARGET_ID.test(v.id) && typeof v.blockedAt === 'string';
}

type ReadableStorage = Pick<Storage, 'getItem'>;
type WritableStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The stored list; anything missing, unreadable or malformed reads as empty (entries that don't parse are dropped). */
export function readEntries(storage: ReadableStorage | null, key: string): BlockEntry[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: BlockEntry[] = [];
    for (const item of parsed) {
      if (!isValidEntry(item)) continue;
      const k = entryKey(item.kind, item.id);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ kind: item.kind, id: item.id, blockedAt: item.blockedAt, ...(typeof item.name === 'string' && item.name ? { name: item.name.slice(0, 200) } : {}) });
    }
    return out.slice(0, MAX_LOCAL_BLOCKS);
  } catch {
    return [];
  }
}

export function writeEntries(storage: WritableStorage | null, key: string, entries: BlockEntry[]): void {
  if (!storage) return;
  try {
    if (entries.length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(entries.slice(0, MAX_LOCAL_BLOCKS)));
  } catch {
    // Storage full or blocked (private mode): the list still holds for this page
  }
}

export function clearEntries(storage: WritableStorage | null, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    // Nothing to clear
  }
}

/** Newest first; blocking again keeps the first entry. */
export function addEntry(entries: BlockEntry[], entry: BlockEntry): BlockEntry[] {
  if (entries.some((e) => e.kind === entry.kind && e.id === entry.id)) return entries;
  return [entry, ...entries];
}

export function removeEntry(entries: BlockEntry[], kind: BlockKind, id: string): BlockEntry[] {
  return entries.filter((e) => !(e.kind === kind && e.id === id));
}

/** The server's list, keeping the names this device already knew for entries the server sent without one. */
export function withKnownNames(server: BlockEntry[], known: BlockEntry[]): BlockEntry[] {
  const names = new Map(known.filter((e) => e.name).map((e) => [entryKey(e.kind, e.id), e.name!]));
  return server.map((e) => (e.name || !names.has(entryKey(e.kind, e.id)) ? e : { ...e, name: names.get(entryKey(e.kind, e.id)) }));
}

/** Who published or wrote an item, as far as the item says: its channel, and the person when posted as themselves. */
export interface BlockSubject {
  channelId?: string | null;
  userId?: string | null;
}

export interface BlockIndex {
  channels: ReadonlySet<string>;
  users: ReadonlySet<string>;
}

export function indexEntries(entries: BlockEntry[]): BlockIndex {
  const channels = new Set<string>();
  const users = new Set<string>();
  for (const e of entries) (e.kind === 'channel' ? channels : users).add(e.id);
  return { channels, users };
}

/**
 * Hidden when the item's channel is blocked, or when it was written by a blocked person. A comment posted
 * as a channel names both the channel and the person: either hides it.
 */
export function isSubjectBlocked(index: BlockIndex, subject: BlockSubject | null | undefined): boolean {
  if (!subject) return false;
  if (subject.channelId && index.channels.has(subject.channelId)) return true;
  if (subject.userId && index.users.has(subject.userId)) return true;
  return false;
}

export function filterBlocked<T>(index: BlockIndex, items: readonly T[], subjectOf: (item: T) => BlockSubject | null | undefined): T[] {
  if (index.channels.size === 0 && index.users.size === 0) return items as T[];
  return items.filter((item) => !isSubjectBlocked(index, subjectOf(item)));
}
