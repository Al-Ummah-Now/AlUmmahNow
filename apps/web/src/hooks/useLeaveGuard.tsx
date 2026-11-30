'use client';

/**
 * Leave guard without browser prompts.
 *
 * While `active`, a click on a link that would leave this page opens the in-app
 * confirm dialog instead of navigating; "Leave" then follows the link. Closing
 * the tab or reloading is guarded only for callers that opt into browser navigation protection.
 */

import { useCallback, useEffect, useRef, type RefObject, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useLanguage } from '@/hooks/useLanguage';
import { useConfirm } from '@/components/ui/confirm-dialog';

// Omitted from the DOM types shipped with this app's TypeScript version.
interface HistoryEntry { key: string; url: string | null }
interface HistoryNavigation extends EventTarget {
  currentEntry: HistoryEntry | null;
  entries(): HistoryEntry[];
  traverseTo(key: string): { finished: Promise<HistoryEntry> };
}
interface HistoryNavigateEvent extends Event {
  navigationType: string;
  destination: { key: string; url: string; sameDocument: boolean };
}

/**
 * The URL a click would navigate this tab to, or null when the click does not
 * leave the page (modified click, new tab, download, same-page anchor).
 */
export function leavingHref(event: MouseEvent, current: URL): URL | null {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const target = event.target instanceof Element ? event.target : null;
  const anchor = target?.closest('a[href]');
  if (!(anchor instanceof HTMLAnchorElement)) return null;
  if (anchor.hasAttribute('download')) return null;
  const frame = anchor.getAttribute('target');
  if (frame && frame !== '_self') return null;
  let url: URL;
  try {
    url = new URL(anchor.getAttribute('href') ?? '', current);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // Only the hash changes: the page stays
  if (url.origin === current.origin && url.pathname === current.pathname && url.search === current.search) return null;
  return url;
}

export function useLeaveGuard(active: boolean, message: string, allowLeaving?: RefObject<boolean>): ReactNode {
  const { t } = useLanguage();
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  const state = useRef({ active, message });
  state.current = { active, message };

  const confirmLeave = useCallback(
    async () => {
      const leave = await confirm({
        title: t.confirmDialog.leaveTitle,
        description: state.current.message,
        confirmLabel: t.confirmDialog.leave,
        cancelLabel: t.confirmDialog.stay,
        testId: 'leave-guard',
      });
      if (leave && allowLeaving) allowLeaving.current = true;
      return leave;
    },
    [allowLeaving, confirm, t]
  );

  useEffect(() => {
    if (!active) return;
    const onClick = (event: MouseEvent) => {
      if (!state.current.active || allowLeaving?.current) return;
      const url = leavingHref(event, new URL(window.location.href));
      if (!url) return;
      // Capture phase on document: runs before Next's <Link> handler
      event.preventDefault();
      event.stopPropagation();
      void confirmLeave().then((leave) => {
        if (!leave) return;
        if (url.origin === window.location.origin) router.push(`${url.pathname}${url.search}${url.hash}`);
        else window.location.assign(url.href);
      });
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [active, allowLeaving, confirmLeave, router]);

  useEffect(() => {
    if (!active || !allowLeaving) return;
    const navigation = (window as Window & { navigation?: HistoryNavigation }).navigation;
    const editorEntry = navigation?.currentEntry?.key;
    const onTraverse = (rawEvent: Event) => {
      const event = rawEvent as HistoryNavigateEvent;
      if (!navigation || allowLeaving.current || event.navigationType !== 'traverse' || !event.destination.sameDocument || !event.cancelable) return;
      if (new URL(event.destination.url).pathname === window.location.pathname) return;
      event.preventDefault();
      void confirmLeave().then((leave) => {
        if (leave) void navigation.traverseTo(event.destination.key).finished.catch(() => undefined);
      });
    };
    // A browser-initiated traversal can be non-cancelable. Restore the editor entry before the
    // app router handles popstate, then ask before repeating the traversal.
    const onPopState = (event: PopStateEvent) => {
      const entry = navigation?.currentEntry;
      if (!navigation || allowLeaving.current || !editorEntry || !entry?.url || entry.key === editorEntry) return;
      const editorUrl = navigation.entries().find((item) => item.key === editorEntry)?.url;
      if (!editorUrl || new URL(entry.url).pathname === new URL(editorUrl).pathname) return;
      event.stopImmediatePropagation();
      void navigation.traverseTo(editorEntry).finished.then(async () => {
        if (await confirmLeave()) await navigation.traverseTo(entry.key).finished;
      }).catch(() => undefined);
    };
    navigation?.addEventListener('navigate', onTraverse);
    window.addEventListener('popstate', onPopState, true);
    const warnOnUnload = (event: BeforeUnloadEvent) => {
      if (allowLeaving.current) return;
      event.preventDefault();
      event.returnValue = true;
    };
    // The Studio editor must also protect browser reload and tab close.
    // eslint-disable-next-line no-restricted-syntax
    window.addEventListener('beforeunload', warnOnUnload);
    return () => {
      navigation?.removeEventListener('navigate', onTraverse);
      window.removeEventListener('popstate', onPopState, true);
      // eslint-disable-next-line no-restricted-syntax
      window.removeEventListener('beforeunload', warnOnUnload);
    };
  }, [active, allowLeaving, confirmLeave]);

  return dialog;
}
