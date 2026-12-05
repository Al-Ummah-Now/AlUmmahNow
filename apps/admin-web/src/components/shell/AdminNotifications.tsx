'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from '@/components/AppLink';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatDate, formatStat } from '@/i18n/translate';
import { readNotifications, saveNotificationEmail, setNotificationsRead } from '@/lib/api/admin-notifications';
import { mergeNotificationPages, type NotificationCategory, type NotificationPage } from '@/lib/admin-notifications/model';
import { useAdminLive } from '@/lib/live/useAdminLive';
import { parseAlertKey } from '@/app/(protected)/costs/model';
import { cardClass, linkClass } from '@/components/ui';
import { Icon } from './icons';

export function AdminNotifications({ full = false, initialPage }: { full?: boolean; initialPage?: NotificationPage }) {
  const { locale, t } = useLanguage();
  const [page, setPage] = useState<NotificationPage | null>(initialPage ?? null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const panel = useRef<HTMLDetailsElement>(null);
  const button = useRef<HTMLElement>(null);
  const refresh = useCallback(async (before?: number) => {
    const version = ++request.current;
    const result = await readNotifications(before);
    if (version !== request.current) return;
    setFailed(!result.ok);
    if (result.ok) setPage((previous) => before && previous
      ? { ...result.data, items: mergeNotificationPages(previous.items, result.data.items) }
      : result.data);
  }, []);

  useEffect(() => { if (!initialPage) void refresh(); }, [initialPage, refresh]);
  useAdminLive(['notifications', 'moderation'], () => void refresh(), { poll: refresh, pollMs: 30_000, catchUpOnFirstLive: true });

  useEffect(() => {
    if (full) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target)) {
        panel.current?.removeAttribute('open');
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

  const costDetail = (key: string) => {
    const alert = parseAlertKey(key);
    if (alert.type === 'other') return null;
    if (alert.type === 'allowance') return t('notifications.cost.allowance', { meter: t(`costs.cloudflare.meters.${alert.meter}`) });
    return t(`notifications.cost.${alert.type}`);
  };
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
                <Link href={item.href} onClick={() => panel.current?.removeAttribute('open')} className={`${linkClass} ${item.isRead ? '' : 'font-bold'}`}>
                  {t(`notifications.categories.${item.category}`)}
                  {item.detail && <>{t('common.sep')}<bdi>{item.category === 'costs'
                    ? costDetail(item.detail)
                    : item.detail}</bdi></>}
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
        <fieldset className="space-y-2 border-t border-border pt-3">
          <legend className="font-semibold">{t('notifications.email')}</legend>
          {Object.entries(page.email).map(([category, enabled]) => (
            <label key={category} className="flex items-center gap-2">
              <input type="checkbox" checked={enabled} disabled={busy} onChange={(event) => {
                const checked = event.currentTarget.checked;
                void update(() => saveNotificationEmail(category as NotificationCategory, checked, locale));
              }} />
              {t(`notifications.categories.${category as NotificationCategory}`)}
            </label>
          ))}
        </fieldset>
      )}
      {!full && <Link className={linkClass} href="/notifications" onClick={() => panel.current?.removeAttribute('open')}>{t('notifications.viewAll')}</Link>}
    </>
  );
  if (full) return <section className={`${cardClass} space-y-4`}>{content}</section>;
  return (
    <details ref={panel} className="sm:relative" onKeyDown={(event) => {
      if (event.key === 'Escape' && panel.current?.open) {
        panel.current.open = false;
        button.current?.focus();
        event.stopPropagation();
      }
    }}>
      <summary ref={button} className="aun-icon-btn relative cursor-pointer list-none" aria-label={page?.unread ? t('notifications.badge', { count: page.unread }) : title}>
        <Icon name="bell" />
        {!!page?.unread && <span aria-hidden="true" className="absolute -end-1 -top-1 rounded-full bg-chip-pending-bg px-1 text-xs text-chip-pending-fg">{formatStat(page.unread, locale)}</span>}
      </summary>
      <div className="absolute inset-x-3 top-full z-40 mt-2 max-h-[75dvh] sm:inset-x-auto sm:end-0 sm:w-80 space-y-3 overflow-auto rounded-lg border border-border bg-surface p-4 text-fg shadow-lg">
        {content}
      </div>
    </details>
  );
}
