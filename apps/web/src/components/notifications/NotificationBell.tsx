'use client';

import { unreadBadge } from '@/lib/navigation/destinations';
import { createPortal } from 'react-dom';
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import Link from '@/components/common/AppLink';
import { Bell, Settings } from 'lucide-react';
import { useAuth } from '@/components/AuthProvider/authContext';
import { useLanguage } from '@/hooks/useLanguage';
import { useNotificationBell } from '@/hooks/useNotificationBell';
import { fillTemplate } from '@/lib/i18n/translations/library-notifications';
import { NotificationRow } from './NotificationRow';
import { useFitToViewport } from '@/hooks/useFitToViewport';
import { syncWebPush } from '@/lib/push/web-push';

interface NotificationBellProps {
  /** Text direction of the surrounding header; the dropdown opens toward the page. */
  dir?: 'ltr' | 'rtl';
  /** Where its row goes in the menu while larger text takes the bell out of the bar (aun-nav.css "larger text") */
  moreSlot?: HTMLElement | null;
  /** Its name while there is something new, else null: the menu's button says it while the bell is in the menu */
  onNew?: (label: string | null) => void;
}

/**
 * Header bell (Story 29.10): a badge of what is new since the menu was last opened, realtime
 * across tabs and devices, and a dropdown of the latest notifications. Opening it clears the
 * badge; whether it also marks the shown notifications read is a platform setting (menuOpen).
 * Rows keep their own read state with Mark as read / unread. Signed-in users only.
 */
export function NotificationBell({ dir = 'ltr', moreSlot = null, onNew }: NotificationBellProps) {
  const { user } = useAuth();
  const { t, lang } = useLanguage();
  const texts = t.notificationCenter;
  const { unseenCount, unreadCount, latest, isLoading, error, menuOpened, markRead, markUnread, markAllRead } = useNotificationBell(user?.id);
  const [open, setOpen] = useState(false);
  // Never past the screen's edge or bottom (docs/design/NAV.md)
  const panelRef = useFitToViewport<HTMLDivElement>(open);
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  // Browser notifications (#1287): keep this browser's registration current (subscription, language)
  useEffect(() => {
    if (user?.id) void syncWebPush(user.id, lang);
  }, [user?.id, lang]);

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    void menuOpened();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(true);
    };
    const onClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
    // menuOpened changes with the user only; re-running on it would record a second open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, close]);

  const newLabel = user && unseenCount > 0 ? fillTemplate(texts.bellLabelNew, { count: unreadBadge(unseenCount, lang) }) : null;
  useEffect(() => onNew?.(newLabel), [newLabel, onNew]);

  if (!user) return null;

  const badge = unreadBadge(unseenCount, lang);
  // The name carries the badge exactly as shown ("9+", Eastern Arabic (Hindi) numerals in Arabic) so it
  // contains the visible text (WCAG 2.5.3 label-in-name)
  const label = newLabel ?? texts.bellLabel;

  return (
    <div className={moreSlot ? 'aun-bell relative' : 'relative'} ref={containerRef} dir={dir}>
      {moreSlot && createPortal(
        <Link href={`/${lang}/notifications`} className="nv aun-more aun-more-bell" data-testid="more-notifications">
          <Bell aria-hidden="true" /><span>{label}</span>
        </Link>,
        moreSlot,
      )}
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        // A header control like every other (aun-nav.css .aun-icon-btn: 40px, the nav border, 18px icon)
        className="aun-icon-btn relative"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-haspopup="dialog"
        data-testid="notification-bell"
      >
        <Bell aria-hidden="true" />
        {unseenCount > 0 && (
          <span
            data-testid="notification-badge"
            className="absolute -top-1 end-0 min-w-[1.1rem] h-[1.1rem] rounded-full bg-[var(--fanous-c-button-destructive-bg)] px-1 text-[0.65rem] font-bold leading-[1.1rem] !text-[var(--fanous-c-button-destructive-text)] text-center"
            aria-hidden="true"
          >
            {badge}
          </span>
        )}
      </button>

      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label={texts.latest}
          data-testid="notification-dropdown"
          // Popover surface and text from the theme's dialog tokens. data-popover keeps the header's
          // nav colours (system.css .ah-end) out of it; the panel glass (system.css [data-popover]), more opaque than a card.
          data-popover=""
          className="absolute end-0 z-50 mt-2 w-[min(24rem,calc(100vw-2rem))] overflow-y-auto overscroll-contain rounded-lg border border-[var(--fanous-c-dialog-border)] bg-[var(--fanous-c-dialog-bg)] text-[var(--fanous-c-dialog-text)] shadow-lg [--nr-muted:var(--fanous-c-dialog-muted)] [--nr-secondary:var(--fanous-c-dialog-text)] [--nr-text:var(--fanous-c-dialog-text)]"
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--fanous-c-dialog-border)] px-3 py-2">
            <h2 className="text-sm font-semibold text-[var(--fanous-c-dialog-text)]">{texts.title}</h2>
            <div className="flex items-center gap-1">
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => void markAllRead()}
                  className="rounded px-2 py-1 text-xs font-medium text-[var(--fanous-c-dialog-text)] underline-offset-2 hover:bg-[var(--m-hover)] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fanous-c-form-focus-ring)]"
                  data-testid="notification-mark-all-read"
                >
                  {texts.markAllRead}
                </button>
              )}
              <Link
                href={`/${lang}/settings#notifications`}
                onClick={() => close()}
                className="rounded p-1.5 text-[var(--fanous-c-dialog-muted)] hover:bg-[var(--m-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fanous-c-form-focus-ring)]"
                aria-label={texts.settings}
                title={texts.settings}
              >
                <Settings className="h-4 w-4" aria-hidden="true" />
              </Link>
            </div>
          </div>

          <div className="max-h-[60vh] overflow-y-auto">
            {isLoading && latest.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-[var(--fanous-c-dialog-muted)]" role="status">{t.common.loading}</p>
            ) : error && latest.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-[var(--fanous-c-dialog-text)]" role="alert">{texts.loadError}</p>
            ) : latest.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-[var(--fanous-c-dialog-muted)]" data-testid="notification-empty">{texts.empty}</p>
            ) : (
              <ul className="divide-y divide-[var(--fanous-c-dialog-border)]">
                {latest.map((item) => (
                  <NotificationRow
                    key={item.id}
                    item={item}
                    compact
                    onOpen={(n) => {
                      if (!n.isRead) void markRead(n.id);
                      close();
                    }}
                    onMarkRead={(n) => void markRead(n.id)}
                    onMarkUnread={(n) => void markUnread(n.id)}
                  />
                ))}
              </ul>
            )}
          </div>

          <Link
            href={`/${lang}/notifications`}
            onClick={() => close()}
            className="block border-t border-[var(--fanous-c-dialog-border)] px-3 py-2 text-center text-sm font-medium text-[var(--fanous-c-dialog-text)] underline-offset-2 hover:bg-[var(--m-hover)] hover:underline"
            data-testid="notification-see-all"
          >
            {texts.seeAll}
          </Link>
        </div>
      )}
    </div>
  );
}

export default NotificationBell;
