'use client';

/**
 * The channels and people this viewer blocked (wiki AUN-VIEWER-BLOCKS), for every page: lists, feeds,
 * search, comments, posts and live chat hide what they published or wrote.
 *
 * - Signed out: the list is kept on this device (localStorage, with names) and mirrored in the `aun_vb`
 *   cookie, so the server renders pages without it too; merged into the account at sign-in. At most
 *   MAX_GUEST_BLOCKS (what fits the cookie); signing in keeps more.
 * - Signed in: the account's list (api-videos /api/blocked-channels), which follows the account to every
 *   device. The server reads it for every page (lib/viewer-blocks/server.ts) and api-videos leaves blocked
 *   items out of the lists it answers.
 *
 * `initial` is what the server rendered the page with: the first client render uses the same list, so
 * nothing blocked is ever painted, before or after hydration.
 *
 * `requestBlock` asks first (confirm dialog), then blocks and shows the app's Undo toast (lib/undo-toast).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { fillTemplate } from '@al-ummah/shared-types';
import { useOptionalAuth } from '@/components/AuthProvider/authContext';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useLanguage } from '@/hooks/useLanguage';
import { browserStorage } from '@/lib/home/sign-in-banner';
import { logger } from '@/lib/logger-client';
import { subscriptionsChanged } from '@/lib/subscriptions/menu-store';
import { showUndoToast } from '@/lib/undo-toast';
import { addBlock, fetchBlocks, mergeBlocks, removeBlock } from '@/lib/viewer-blocks/api';
import { GUEST_BLOCKS_COOKIE, GUEST_COOKIE_MIRROR_KEY, MAX_GUEST_BLOCKS, blocksCookie, encodeGuestBlocks } from '@/lib/viewer-blocks/cookie';
import type { InitialViewerBlocks } from '@/lib/viewer-blocks/server';
import { useViewerBlocksText } from '@/components/viewer-blocks/useViewerBlocksText';
import {
  GUEST_STORAGE_KEY,
  accountStorageKey,
  addEntry,
  clearEntries,
  filterBlocked,
  indexEntries,
  isSubjectBlocked,
  readEntries,
  removeEntry,
  withKnownNames,
  writeEntries,
  entryName,
  type BlockEntry,
  type BlockNames,
  type BlockIndex,
  type BlockKind,
  type BlockSubject,
} from '@/lib/viewer-blocks/store';

export interface BlockTarget {
  kind: BlockKind;
  id: string;
  /** Shown in the dialog and kept for Settings: the name as the page shows it */
  name: string;
  /** Its name in each language, when the page knows them (blockNames), so Settings reads right in the other language */
  names?: BlockNames;
}

export interface ViewerBlocksContextValue {
  entries: BlockEntry[];
  index: BlockIndex;
  signedIn: boolean;
  isChannelBlocked: (channelId: string | null | undefined) => boolean;
  isBlocked: (subject: BlockSubject | null | undefined) => boolean;
  filter: <T>(items: readonly T[], subjectOf: (item: T) => BlockSubject | null | undefined) => T[];
  /** Asks, blocks, and shows the toast with Undo; true when blocked */
  requestBlock: (target: BlockTarget) => Promise<boolean>;
  /** Unblocks at once (Settings, the blocked channel page) and says so */
  unblock: (kind: BlockKind, id: string, name?: string) => Promise<boolean>;
}

const EMPTY_INDEX: BlockIndex = { channels: new Set(), users: new Set() };

const NO_PROVIDER: ViewerBlocksContextValue = {
  entries: [],
  index: EMPTY_INDEX,
  signedIn: false,
  isChannelBlocked: () => false,
  isBlocked: () => false,
  filter: (items) => items as never,
  requestBlock: async () => false,
  unblock: async () => false,
};

const ViewerBlocksContext = createContext<ViewerBlocksContextValue | null>(null);

/** Outside the provider (a page rendered on its own, a unit test) nothing is blocked. */
export function useViewerBlocks(): ViewerBlocksContextValue {
  return useContext(ViewerBlocksContext) ?? NO_PROVIDER;
}

/** Mirrors this device's signed-out list into the cookie the server renders from. */
/** The cookie the server renders from, and its mirror the head script checks it against */
function writeGuestCookie(entries: BlockEntry[]): void {
  try {
    const value = encodeGuestBlocks(entries);
    document.cookie = blocksCookie(GUEST_BLOCKS_COOKIE, value);
    const storage = browserStorage();
    if (value) storage?.setItem(GUEST_COOKIE_MIRROR_KEY, value);
    else storage?.removeItem(GUEST_COOKIE_MIRROR_KEY);
  } catch {
    // Cookies or storage blocked: the list still holds in this browser
  }
}

export function ViewerBlocksProvider({ children, initial }: { children: ReactNode; initial?: InitialViewerBlocks }) {
  const { user } = useOptionalAuth();
  const userId = user?.id ?? null;
  const { lang } = useLanguage();
  const blockText = useViewerBlocksText();
  const text = blockText;
  const { confirm, dialog } = useConfirm();
  // The list the server rendered with (same viewer), so hydration matches and nothing blocked paints
  const [entries, setEntries] = useState<BlockEntry[]>(() => (initial && initial.userId === userId && initial.entries ? initial.entries : []));
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const serverEntries = initial && initial.userId === userId ? initial.entries : null;

  const storageKey = userId ? accountStorageKey(userId) : GUEST_STORAGE_KEY;

  // This device's list (names, and anything the cookie lost), then (signed in) the account's, merging what
  // was kept signed out
  useEffect(() => {
    const storage = browserStorage();
    if (!userId) {
      const local = readEntries(storage, GUEST_STORAGE_KEY);
      const next = local.length ? local : entriesRef.current;
      setEntries(next);
      if (!local.length && next.length) writeEntries(storage, GUEST_STORAGE_KEY, next);
      writeGuestCookie(next);
      return;
    }
    const cached = readEntries(storage, accountStorageKey(userId));
    const guest = readEntries(storage, GUEST_STORAGE_KEY);
    if (serverEntries && !guest.length) {
      // The server's list, read for this page: keep the names this device knew
      const next = withKnownNames(serverEntries, cached);
      setEntries(next);
      writeEntries(storage, accountStorageKey(userId), next);
      return;
    }
    if (!serverEntries) setEntries(cached);
    let cancelled = false;
    void (async () => {
      const server = guest.length ? await mergeBlocks(guest) : await fetchBlocks();
      if (cancelled || !server) return;
      if (guest.length) {
        clearEntries(storage, GUEST_STORAGE_KEY);
        writeGuestCookie([]);
        logger.debug('[ViewerBlocks] Merged this device’s list into the account', { count: guest.length });
      }
      const next = withKnownNames(server, [...cached, ...guest]);
      setEntries(next);
      writeEntries(storage, accountStorageKey(userId), next);
    })();
    return () => {
      cancelled = true;
    };
    // serverEntries is the page's first render; later renders keep the list in state
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // Another tab blocked or unblocked
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey) setEntries(readEntries(browserStorage(), storageKey));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [storageKey]);

  const notice = useCallback((message: string) => {
    showUndoToast({ message, dismissLabel: text.dismiss, testId: 'block-toast' });
  }, [text]);

  const save = useCallback((next: BlockEntry[]) => {
    setEntries(next);
    writeEntries(browserStorage(), storageKey, next);
    if (!userId) writeGuestCookie(next);
  }, [storageKey, userId]);

  const index = useMemo(() => (entries.length ? indexEntries(entries) : EMPTY_INDEX), [entries]);

  /** Blocks; the identities a channel block unsubscribed (for Undo), or null when it didn't block */
  const block = useCallback(async (target: BlockTarget): Promise<string[] | null> => {
    const before = entriesRef.current;
    if (!userId && before.length >= MAX_GUEST_BLOCKS) {
      notice(fillTemplate(lang, text.guestLimitReached, { count: MAX_GUEST_BLOCKS }));
      return null;
    }
    const names: BlockNames = { ...target.names, ...(target.name && (lang === 'en' || lang === 'ar') ? { [lang]: target.name } : {}) };
    save(addEntry(before, { kind: target.kind, id: target.id, name: target.name, ...(Object.keys(names).length ? { names } : {}), blockedAt: new Date().toISOString() }));
    if (!userId) return [];
    const result = await addBlock(target.kind, target.id);
    if (result.ok) {
      // A block ends the subscriptions to the channel
      if (result.unsubscribed?.length) subscriptionsChanged(target.id);
      return result.unsubscribed ?? [];
    }
    save(removeEntry(entriesRef.current, target.kind, target.id));
    notice(result.error === 'limit' ? text.limitReached : text.failed);
    return null;
  }, [lang, notice, save, text, userId]);

  /**
   * Unblocks without a word; false (and the entry back) when the account's list couldn't be changed.
   * `resubscribe`: Undo right after a block subscribes these identities again.
   */
  const quietUnblock = useCallback(async (kind: BlockKind, id: string, resubscribe: string[] = []): Promise<boolean> => {
    const removed = entriesRef.current.find((e) => e.kind === kind && e.id === id);
    save(removeEntry(entriesRef.current, kind, id));
    if (userId && !(await removeBlock(kind, id, resubscribe))) {
      if (removed) save(addEntry(entriesRef.current, removed));
      return false;
    }
    if (userId && kind === 'channel') subscriptionsChanged();
    return true;
  }, [save, userId]);

  const unblock = useCallback(async (kind: BlockKind, id: string, name?: string): Promise<boolean> => {
    const entry = entriesRef.current.find((e) => e.kind === kind && e.id === id);
    const known = entry ? entryName(entry, lang) : undefined;
    const done = await quietUnblock(kind, id);
    notice(done ? fillTemplate(lang, text.unblocked, { name: name || known || text.unknownName }) : text.unblockFailed);
    return done;
  }, [lang, notice, quietUnblock, text]);

  const requestBlock = useCallback(async (target: BlockTarget): Promise<boolean> => {
    const ok = await confirm({
      title: fillTemplate(lang, text.confirmTitle, { name: target.name }),
      description: target.kind === 'channel' ? (userId ? text.confirmChannelBodySignedIn : text.confirmChannelBody) : text.confirmPersonBody,
      confirmLabel: text.confirm,
      cancelLabel: text.cancel,
      testId: 'block-confirm',
    });
    if (!ok) return false;
    const unsubscribed = await block(target);
    if (unsubscribed) {
      showUndoToast({
        message: target.kind === 'channel' ? (unsubscribed.length ? text.blockedChannelUnsubscribed : text.blockedChannel) : text.blockedPerson,
        dismissLabel: text.dismiss,
        testId: 'block-toast',
        undo: {
          label: text.undo,
          busyLabel: text.undoing,
          failedMessage: text.unblockFailed,
          run: async () => {
            if (!(await quietUnblock(target.kind, target.id, unsubscribed))) throw new Error('unblock failed');
          },
        },
      });
    }
    return !!unsubscribed;
  }, [block, confirm, lang, quietUnblock, text, userId]);

  const value = useMemo<ViewerBlocksContextValue>(() => ({
    entries,
    index,
    signedIn: !!userId,
    isChannelBlocked: (channelId) => !!channelId && index.channels.has(channelId),
    isBlocked: (subject) => isSubjectBlocked(index, subject),
    filter: (items, subjectOf) => filterBlocked(index, items, subjectOf),
    requestBlock,
    unblock,
  }), [entries, index, requestBlock, unblock, userId]);

  return (
    <ViewerBlocksContext.Provider value={value}>
      {children}
      {dialog}
    </ViewerBlocksContext.Provider>
  );
}

export default ViewerBlocksProvider;
