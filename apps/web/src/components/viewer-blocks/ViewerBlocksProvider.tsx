'use client';

/**
 * The channels and people this viewer blocked (wiki AUN-VIEWER-BLOCKS), for every page: lists, feeds,
 * search, comments, posts and live chat hide what they published or wrote.
 *
 * - Signed out: the list is kept on this device (localStorage) and merged into the account at sign-in.
 * - Signed in: the account's list (api-videos /api/blocked-channels), cached on the device so a reload
 *   hides blocked channels at once; it follows the account to every device.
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
import { showUndoToast } from '@/lib/undo-toast';
import { addBlock, fetchBlocks, mergeBlocks, removeBlock } from '@/lib/viewer-blocks/api';
import { useViewerBlocksText } from '@/components/viewer-blocks/useViewerBlocksText';
import {
  GUEST_STORAGE_KEY,
  MAX_LOCAL_BLOCKS,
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
  type BlockEntry,
  type BlockIndex,
  type BlockKind,
  type BlockSubject,
} from '@/lib/viewer-blocks/store';

export interface BlockTarget {
  kind: BlockKind;
  id: string;
  /** Shown in the dialog and kept for Settings */
  name: string;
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

export function ViewerBlocksProvider({ children }: { children: ReactNode }) {
  const { user } = useOptionalAuth();
  const userId = user?.id ?? null;
  const { lang } = useLanguage();
  const blockText = useViewerBlocksText();
  const text = blockText;
  const { confirm, dialog } = useConfirm();
  const [entries, setEntries] = useState<BlockEntry[]>([]);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  const storageKey = userId ? accountStorageKey(userId) : GUEST_STORAGE_KEY;

  // Load this device's list at once, then (signed in) the account's, merging what was kept signed out
  useEffect(() => {
    const storage = browserStorage();
    if (!userId) {
      setEntries(readEntries(storage, GUEST_STORAGE_KEY));
      return;
    }
    const cached = readEntries(storage, accountStorageKey(userId));
    setEntries(cached);
    let cancelled = false;
    void (async () => {
      const guest = readEntries(storage, GUEST_STORAGE_KEY);
      const server = guest.length ? await mergeBlocks(guest) : await fetchBlocks();
      if (cancelled || !server) return;
      if (guest.length) {
        clearEntries(storage, GUEST_STORAGE_KEY);
        logger.debug('[ViewerBlocks] Merged this device’s list into the account', { count: guest.length });
      }
      const next = withKnownNames(server, [...cached, ...guest]);
      setEntries(next);
      writeEntries(storage, accountStorageKey(userId), next);
    })();
    return () => {
      cancelled = true;
    };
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
  }, [storageKey]);

  const index = useMemo(() => (entries.length ? indexEntries(entries) : EMPTY_INDEX), [entries]);

  const block = useCallback(async (target: BlockTarget): Promise<boolean> => {
    const before = entriesRef.current;
    if (!userId && before.length >= MAX_LOCAL_BLOCKS) {
      notice(text.limitReached);
      return false;
    }
    save(addEntry(before, { kind: target.kind, id: target.id, name: target.name, blockedAt: new Date().toISOString() }));
    if (!userId) return true;
    const result = await addBlock(target.kind, target.id);
    if (result.ok) return true;
    save(removeEntry(entriesRef.current, target.kind, target.id));
    notice(result.error === 'limit' ? text.limitReached : text.failed);
    return false;
  }, [notice, save, text, userId]);

  /** Unblocks without a word; false (and the entry back) when the account's list couldn't be changed */
  const quietUnblock = useCallback(async (kind: BlockKind, id: string): Promise<boolean> => {
    const removed = entriesRef.current.find((e) => e.kind === kind && e.id === id);
    save(removeEntry(entriesRef.current, kind, id));
    if (userId && !(await removeBlock(kind, id))) {
      if (removed) save(addEntry(entriesRef.current, removed));
      return false;
    }
    return true;
  }, [save, userId]);

  const unblock = useCallback(async (kind: BlockKind, id: string, name?: string): Promise<boolean> => {
    const known = entriesRef.current.find((e) => e.kind === kind && e.id === id)?.name;
    const done = await quietUnblock(kind, id);
    notice(done ? fillTemplate(lang, text.unblocked, { name: name || known || text.unknownName }) : text.unblockFailed);
    return done;
  }, [lang, notice, quietUnblock, text]);

  const requestBlock = useCallback(async (target: BlockTarget): Promise<boolean> => {
    const ok = await confirm({
      title: fillTemplate(lang, text.confirmTitle, { name: target.name }),
      description: target.kind === 'channel' ? text.confirmChannelBody : text.confirmPersonBody,
      confirmLabel: text.confirm,
      cancelLabel: text.cancel,
      testId: 'block-confirm',
    });
    if (!ok) return false;
    const done = await block(target);
    if (done) {
      showUndoToast({
        message: target.kind === 'channel' ? text.blockedChannel : text.blockedPerson,
        dismissLabel: text.dismiss,
        testId: 'block-toast',
        undo: {
          label: text.undo,
          busyLabel: text.undoing,
          failedMessage: text.unblockFailed,
          run: async () => {
            if (!(await quietUnblock(target.kind, target.id))) throw new Error('unblock failed');
          },
        },
      });
    }
    return done;
  }, [block, confirm, lang, quietUnblock, text]);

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
