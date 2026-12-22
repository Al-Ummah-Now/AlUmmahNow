'use client';

/**
 * "Not interested" (Epic 29.11, #372): a video leaves the viewer's suggestions at once, with Undo in the app's
 * toast, and stays out from the next page load on.
 *
 * - Signed in: the account's list (/api/not-interested). api-videos leaves its videos out of every suggestion
 *   list it answers, so the browser only has to hide what was marked since the page loaded.
 * - Signed out: this device's list (lib/not-interested/device.ts), which the web's server sends along with its
 *   list reads; merged into the account at sign-in.
 *
 * It applies only inside <SuggestionSurface>: Home, All videos, Explore and the sections page. Search,
 * channels, playlists and subscriptions keep showing the video, and their card menus don't offer it.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useOptionalAuth } from '@/components/AuthProvider/authContext';
import { useLanguage } from '@/hooks/useLanguage';
import { logger } from '@/lib/logger-client';
import { addToAccount, mergeIntoAccount, removeFromAccount } from '@/lib/not-interested/api';
import { NOT_INTERESTED_STORAGE_KEY, readDeviceList, writeDeviceList } from '@/lib/not-interested/device';
import { showUndoToast } from '@/lib/undo-toast';

interface NotInterestedContextValue {
  hidden: ReadonlySet<string>;
  /** Hides the video, saves it and offers Undo; says so when it couldn't be saved */
  mark: (videoId: string) => Promise<void>;
  /** Lets the video be suggested again; false when it couldn't be saved */
  restore: (videoId: string) => Promise<boolean>;
}

const NotInterestedContext = createContext<NotInterestedContextValue | null>(null);
const SurfaceContext = createContext(false);
const NONE: ReadonlySet<string> = new Set();

const without = (ids: ReadonlySet<string>, id: string): ReadonlySet<string> => new Set([...ids].filter((x) => x !== id));

export function NotInterestedProvider({ children }: { children: ReactNode }) {
  const { user } = useOptionalAuth();
  const userId = user?.id ?? null;
  const text = useLanguage().t.homeFeed;
  const [hidden, setHidden] = useState<ReadonlySet<string>>(NONE);

  useEffect(() => {
    const device = readDeviceList();
    setHidden(device.length ? new Set(device) : NONE);
    if (!device.length) return;
    // Signed out: also writes the cookie again when the browser dropped it
    if (!userId) writeDeviceList(device);
    else {
      void mergeIntoAccount(device).then((merged) => {
        if (!merged) return;
        writeDeviceList([]);
        logger.debug('[NotInterested] Merged this device’s list into the account', { count: device.length });
      });
    }
  }, [userId]);

  // Signed out, another tab changed the list
  useEffect(() => {
    if (userId) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === NOT_INTERESTED_STORAGE_KEY) setHidden(new Set(readDeviceList()));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [userId]);

  const restore = useCallback(async (videoId: string) => {
    if (userId && !(await removeFromAccount(videoId))) return false;
    // Signed in too: a list whose merge failed is merged again later and would bring the video back
    const device = readDeviceList();
    if (device.includes(videoId)) writeDeviceList(device.filter((id) => id !== videoId));
    setHidden((ids) => without(ids, videoId));
    return true;
  }, [userId]);

  const mark = useCallback(async (videoId: string) => {
    setHidden((ids) => new Set([...ids, videoId]));
    if (!userId) writeDeviceList([videoId, ...readDeviceList().filter((id) => id !== videoId)]);
    else if (!(await addToAccount(videoId))) {
      setHidden((ids) => without(ids, videoId));
      showUndoToast({ message: text.hideFailed, dismissLabel: text.dismiss, testId: 'not-interested-toast' });
      return;
    }
    showUndoToast({
      message: text.hidden,
      dismissLabel: text.dismiss,
      testId: 'not-interested-toast',
      undo: {
        label: text.undo,
        busyLabel: text.undoing,
        failedMessage: text.undoFailed,
        run: async () => {
          if (!(await restore(videoId))) throw new Error('restore failed');
        },
      },
    });
  }, [restore, text, userId]);

  const value = useMemo(() => ({ hidden, mark, restore }), [hidden, mark, restore]);
  return <NotInterestedContext.Provider value={value}>{children}</NotInterestedContext.Provider>;
}

/** Everything inside suggests videos: cards leave out what the viewer is not interested in and offer to mark one. */
export function SuggestionSurface({ children }: { children: ReactNode }) {
  return <SurfaceContext.Provider value={true}>{children}</SurfaceContext.Provider>;
}

/** For Settings: the way back. null outside the provider. */
export function useNotInterestedList(): NotInterestedContextValue | null {
  return useContext(NotInterestedContext);
}

/** What a suggestion list hides, and how to mark one; hides nothing and `mark` is null outside a surface. */
export function useSuggestions(): { isHidden: (videoId: string) => boolean; filter: <T extends { id: string }>(videos: readonly T[]) => T[]; mark: NotInterestedContextValue['mark'] | null } {
  const surface = useContext(SurfaceContext);
  const context = useContext(NotInterestedContext);
  const hidden = surface && context ? context.hidden : NONE;
  const mark = surface && context ? context.mark : null;
  return useMemo(() => ({
    isHidden: (videoId) => hidden.has(videoId),
    filter: (videos) => (hidden.size ? videos.filter((v) => !hidden.has(v.id)) : (videos as never)),
    mark,
  }), [hidden, mark]);
}
