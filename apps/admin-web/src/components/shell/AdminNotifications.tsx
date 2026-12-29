'use client';

import { pluralCategory } from '@al-ummah/shared-types';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import Link from '@/components/AppLink';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatDate, formatNumber } from '@/i18n/translate';
import { saveNotificationEmail, setNotificationsRead } from '@/lib/api/admin-notifications';
import { mergeNotificationPages, type NotificationCategory, type NotificationPage } from '@/lib/admin-notifications/model';
import { useAdminLive } from '@/lib/live/useAdminLive';
import { parseAlertKey } from '@/app/(protected)/costs/model';
import { cardClass, linkClass } from '@/components/ui';
import { SETTING_SECTION_CLASS } from '@/components/settings/anchor';
import { Icon } from './icons';

import { HelpCard } from '@/components/help/HelpCard';
export function AdminNotifications({ full = false, initialPage, onUnread }: { full?: boolean; initialPage?: NotificationPage; /** The bell's name while something is unread, else null: the menu's buttons say it while the bell is in the menu */ onUnread?: (label: string | null) => void }) {
  const { locale, t } = useLanguage();
  const [page, setPage] = useState<NotificationPage | null>(initialPage ?? null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const refresh = useCallback(async (before?: number) => {
    const version = ++request.current;
    const query = before === undefined ? '' : `?before=${before}`;
    const data = await fetch(`/api/notifications${query}`, { cache: 'no-store' }).then(async (response) => {
      if (!response.ok) return null;
      const result = await response.json() as { ok: true; data: NotificationPage };
      return result.data;
    }).catch(() => null);
    if (version !== request.current) return;
    setFailed(!data);
    if (data) setPage((previous) => before && previous
      ? { ...data, items: mergeNotificationPages(previous.items, data.items) }
      : data);
  }, []);

  useEffect(() => { if (!initialPage) void refresh(); }, [initialPage, refresh]);
  useAdminLive(['notifications', 'moderation'], () => void refresh(), { poll: refresh, pollMs: 30_000, catchUpOnFirstLive: true });

  useEffect(() => {
    if (full) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [full]);

  async function update(action: () => Promise<{ ok: boolean }>) {
    setBusy(true);
    try {
      const result = await action();
      if (result.ok) await refresh();
      else setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const releaseDetail = (detail: string) => {
    try {
      const { product, repo, tag, count } = JSON.parse(detail);
      const group = repo === 'AlUmmahNow' && product === 'admin' ? 'admin' : repo === 'AlUmmahNow' ? 'site' : 'devices';
      if (typeof tag !== 'string' || !Number.isSafeInteger(count)) return t('releaseNotes.liveNotification');
      const category = count === 0 ? 'zero' : pluralCategory(locale, count);
      return <>{t('releaseNotes.notificationProduct', { product: t(`releaseNotes.tabs.${group}`) })}{' '}
        <bdi dir="ltr" className="inline-block rounded border border-border px-1 font-mono text-xs" data-help-exempt="The release version is part of the notification link">{tag}</bdi>{' '}{t(`releaseNotes.count.${category}`, { count: formatNumber(count, locale) })}</>;
    } catch {
      return t('releaseNotes.liveNotification');
    }
  };
  const costDetail = (key: string) => {
    const alert = parseAlertKey(key);
    if (alert.type === 'other') return null;
    if (alert.type === 'allowance' || alert.type === 'allowanceProjected') return t(`notifications.cost.${alert.type}`, { meter: t(`costs.cloudflare.meters.${alert.meter}`) });
    return t(`notifications.cost.${alert.type}`);
  };
  const unread = page?.unread ? formatNumber(page.unread, locale) : null;
  const unreadLabel = unread ? t('notifications.badge', { count: unread }) : null;
  useEffect(() => onUnread?.(unreadLabel), [unreadLabel, onUnread]);
  const title = t('notifications.title');
  const content = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {full ? <h1 className="text-2xl font-semibold">{title}</h1> : <h2 className="font-semibold">{title}</h2>}
        {!!page?.unread && (
          <button className={linkClass} disabled={busy} onClick={() => void update(() => setNotificationsRead({ all: true, read: true }))}>
            {t('notifications.readAll')}
          </button>
        )}
      </div>
      {failed && <p role="alert" className="text-danger-fg">{t('notifications.failed')}</p>}
      {page?.items.length === 0 && <p className="text-fg-muted">{t('notifications.empty')}</p>}
      {!!page?.items.length && (
        <ul className="divide-y divide-border">
          {page.items.slice(0, full ? undefined : 6).map((item) => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div className="min-w-0">
                <Link href={item.href} onClick={() => setOpen(false)} className={`${linkClass} ${item.isRead ? '' : 'font-bold'}`}>
                  {item.category === 'releases' && item.detail
                    ? releaseDetail(item.detail)
                    : <>{t(`notifications.categories.${item.category}`)}
                      {item.detail && <>{t('common.sep')}<bdi>{item.category === 'costs'
                        ? costDetail(item.detail)
                        : item.detail}</bdi></>}</>}
                </Link>
                <time className="block text-xs text-fg-muted" dateTime={item.createdAt}>{formatDate(item.createdAt, locale, true)}</time>
              </div>
              <button type="button" className={`${linkClass} text-xs`} disabled={busy} onClick={() => void update(() => setNotificationsRead({ id: item.id, read: !item.isRead }))}>
                {t(item.isRead ? 'notifications.unread' : 'notifications.read')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {full && page?.next && <button className={linkClass} disabled={busy} onClick={() => void refresh(page.next!)}>{t('notifications.more')}</button>}
      {full && page && Object.keys(page.email).length > 0 && (
        <fieldset id="notification-emails" className={`${SETTING_SECTION_CLASS} space-y-2 border-t border-border pt-3`}>
          <legend className="font-semibold">{t('notifications.email')}</legend>
          {Object.entries(page.email).map(([category, enabled]) => (
            <label key={category} data-setting={`notification-emails.${category}`} className="flex items-center gap-2">
              <input type="checkbox" checked={enabled} disabled={busy} onChange={(event) => {
                const checked = event.currentTarget.checked;
                void update(() => saveNotificationEmail(category as NotificationCategory, checked, locale));
              }} />
              {t(`notifications.categories.${category as NotificationCategory}`)}
            </label>
          ))}
        </fieldset>
      )}
      {!full && <Link className={linkClass} href="/notifications" onClick={() => setOpen(false)}>{t('notifications.viewAll')}</Link>}
    </>
  );
  if (full) return <HelpCard help="notifications.list" className={`${cardClass} space-y-4`}>{content}</HelpCard>;
  return (
    <div ref={panel} className="aun-bell sm:relative" onKeyDown={(event) => {
      if (event.key === 'Escape' && open) {
        setOpen(false);
        button.current?.focus();
        event.stopPropagation();
      }
    }}>
      <button
        type="button"
        ref={button}
        className="aun-icon-btn relative cursor-pointer"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((previous) => !previous)}
      >
        <Icon name="bell" />
        <span className="sr-only">{unreadLabel ?? title}</span>
        {unread && <span data-help-exempt="count inside the bell button, which names it" aria-hidden="true" className="absolute -end-1 -top-1 rounded-full bg-chip-pending-bg px-1 text-xs text-chip-pending-fg">{unread}</span>}
      </button>
      <div data-help-exempt="the bell menu panel" id={panelId} hidden={!open} className="absolute inset-x-3 top-full z-40 mt-2 max-h-[75dvh] sm:inset-x-auto sm:end-0 sm:w-80 space-y-3 overflow-auto rounded-lg border border-border bg-surface p-4 text-fg shadow-lg">
        {content}
      </div>
    </div>
  );
}
