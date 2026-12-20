import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { AR_TRANSLATIONS } from '@/lib/i18n/translations/ar';
import { localizeActionUrl, relativeTime, renderNotification } from '@/lib/notifications/render';
import { eventToItem } from '@/hooks/useNotificationBell';
import { NotificationRow } from '../NotificationRow';
import { MenuButton } from '@/components/common/MenuButton';
import type { NotificationItem } from '@al-ummah/shared-types';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => {
    const isAr = mockLang === 'ar';
    return {
      t: isAr
        ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
        : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
      lang: mockLang,
      locale: mockLang,
      dir: isAr ? 'rtl' : 'ltr',
      isRTL: isAr,
    };
  },
}));

jest.mock('@/services/api/notifications', () => ({
  NotificationsService: {
    channelBell: jest.fn().mockResolvedValue({ channelId: 'c1', bell: 'all', subscribed: true }),
    setChannelBell: jest.fn().mockResolvedValue(true),
  },
}));

const item = (overrides: Partial<NotificationItem> = {}): NotificationItem => ({
  id: 'n1',
  category: 'new_videos',
  notificationType: 'subscription',
  notificationKey: 'newVideo',
  params: { channelName: 'Noor', videoTitle: 'Tafsir 1' },
  actionUrl: '/video/v1',
  entityId: 'v1',
  isRead: false,
  createdAt: new Date().toISOString(),
  ...overrides,
});

describe('notification rendering', () => {
  it('renders keys in the viewer language with params', () => {
    expect(renderNotification(item(), EN_TRANSLATIONS)).toEqual({ title: 'New video', message: 'Noor uploaded “Tafsir 1”' });
    expect(renderNotification(item(), AR_TRANSLATIONS).message).toContain('Noor');
    expect(renderNotification(item({ notificationKey: 'commentReply', params: { actorName: 'Ali' } }), EN_TRANSLATIONS).message).toBe(
      'Ali replied to your comment',
    );
    expect(renderNotification(item({ notificationKey: 'liveStarted', params: { channelName: 'Noor', streamTitle: 'Jumuah' } }), AR_TRANSLATIONS).title).toBe(
      'مباشر الآن',
    );
  });

  it('a long title in the bell’s clamped line ends with its own ellipsis, isolated in its own direction', () => {
    mockLang = 'ar';
    const videoTitle = 'Commentary on the Forty Hadith of Imam an-Nawawi, Hadith 2: Islam, Iman and Ihsan';
    const row = (compact: boolean) => render(<ul><NotificationRow item={item({ params: { channelName: 'Noor', videoTitle } })} compact={compact} /></ul>);
    const bell = row(true);
    expect(bell.container.textContent).toMatch(/\u2068Commentary on the Forty Hadith of Imam an-Nawawi[^\u2069]*…\u2069/);
    expect(bell.container.querySelector('.clamp-2')).toBeNull();
    bell.unmount();
    expect(row(false).container.textContent).toContain(videoTitle);
    mockLang = 'en';
  });

  it('localizes server action urls and rejects external ones', () => {
    expect(localizeActionUrl('/video/v1', 'ar')).toBe('/ar/video/v1');
    expect(localizeActionUrl('/en/video/v1', 'ar')).toBe('/en/video/v1');
    expect(localizeActionUrl('https://evil.example', 'en')).toBeNull();
    expect(localizeActionUrl('//evil.example', 'en')).toBeNull();
    expect(localizeActionUrl(null, 'en')).toBeNull();
  });

  it('formats relative time', () => {
    const now = Date.parse('2026-11-07T12:00:00Z');
    expect(relativeTime('2026-11-07T11:59:40Z', EN_TRANSLATIONS, 'en', now)).toBe('Just now');
    expect(relativeTime('2026-11-07T11:55:00Z', EN_TRANSLATIONS, 'en', now)).toBe('5 min ago');
    expect(relativeTime('2026-11-07T09:00:00Z', EN_TRANSLATIONS, 'en', now)).toBe('3 h ago');
    expect(relativeTime('2026-11-05T12:00:00Z', AR_TRANSLATIONS, 'ar', now)).toBe('منذ يومين');
  });

  it('uses the Arabic plural forms (never «منذ 2 يوم»)', () => {
    const now = Date.parse('2026-11-30T12:00:00Z');
    const ar = (iso: string) => relativeTime(iso, AR_TRANSLATIONS, 'ar', now).replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660));
    expect(ar('2026-11-30T11:59:00Z')).toBe('منذ دقيقة');
    expect(ar('2026-11-30T11:58:00Z')).toBe('منذ دقيقتين');
    expect(ar('2026-11-30T11:55:00Z')).toBe('منذ 5 دقائق');
    expect(ar('2026-11-30T11:45:00Z')).toBe('منذ 15 دقيقة');
    expect(ar('2026-11-30T10:00:00Z')).toBe('منذ ساعتين');
    expect(ar('2026-11-29T12:00:00Z')).toBe('منذ يوم');
    expect(ar('2026-11-25T12:00:00Z')).toBe('منذ 5 أيام');
    expect(ar('2026-11-19T12:00:00Z')).toBe('منذ 11 يومًا');
  });

  it('turns realtime events into unread list items and ignores unknown keys', () => {
    const fromEvent = eventToItem({
      type: 'notification',
      notificationId: 'x',
      userId: 'u',
      notificationKey: 'newSubscriber',
      notificationType: 'subscription',
      category: 'subscribers',
      params: { channelName: 'C' },
    });
    expect(fromEvent).toMatchObject({ id: 'x', isRead: false, category: 'subscribers', notificationKey: 'newSubscriber' });
    expect(eventToItem({ type: 'notification', notificationId: 'y', userId: 'u', notificationType: 'system' })).toBeNull();
  });
});

describe('NotificationRow', () => {
  beforeEach(() => {
    mockLang = 'en';
  });

  it('shows unread state, links with the locale and exposes read/delete actions', () => {
    const onMarkRead = jest.fn();
    const onDelete = jest.fn();
    render(
      <ul>
        <NotificationRow item={item()} onMarkRead={onMarkRead} onDelete={onDelete} />
      </ul>,
    );
    expect(screen.getByText('New video')).toBeInTheDocument();
    expect(screen.getByRole('link')).toHaveAttribute('href', '/en/video/v1');
    expect(screen.getByTestId('notification-item')).toHaveAttribute('data-read', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Mark as read' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete notification' }));
    expect(onMarkRead).toHaveBeenCalled();
    expect(onDelete).toHaveBeenCalled();
  });

  it('renders Arabic text and links for RTL viewers', () => {
    mockLang = 'ar';
    render(
      <ul>
        <NotificationRow item={item({ isRead: true })} />
      </ul>,
    );
    expect(screen.getByText('مرئي جديد')).toBeInTheDocument();
    expect(screen.getByRole('link')).toHaveAttribute('href', '/ar/video/v1');
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('MenuButton keyboard support', () => {
  it('opens with ArrowDown, moves focus with arrows, selects and closes with Escape', async () => {
    const first = jest.fn();
    const second = jest.fn();
    render(
      <MenuButton
        label="More"
        testId="menu"
        items={[
          { id: 'a', label: 'First', onSelect: first },
          { id: 'b', label: 'Second', onSelect: second },
        ]}
      >
        …
      </MenuButton>,
    );
    const button = screen.getByTestId('menu');
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const items = screen.getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Second' }));
    });
    expect(second).toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
  });
});

describe('ChannelBellMenu', () => {
  beforeEach(() => {
    mockLang = 'en';
  });

  it('loads the current bell and saves a new level', async () => {
    const { NotificationsService } = jest.requireMock('@/services/api/notifications');
    const { ChannelBellMenu } = await import('../ChannelBellMenu');
    render(<ChannelBellMenu channelId="c1" />);
    await waitFor(() => expect(screen.getByTestId('channel-bell')).toHaveAttribute('data-bell', 'all'));
    fireEvent.click(screen.getByTestId('channel-bell-button'));
    expect(screen.getByRole('menuitemradio', { name: /^All/ })).toHaveAttribute('aria-checked', 'true');
    await act(async () => {
      fireEvent.click(screen.getByTestId('channel-bell-option-none'));
    });
    expect(NotificationsService.setChannelBell).toHaveBeenCalledWith('c1', 'none');
    await waitFor(() => expect(screen.getByTestId('channel-bell')).toHaveAttribute('data-bell', 'none'));
  });

  it('keeps the picked level when the initial load resolves after it', async () => {
    const { NotificationsService } = jest.requireMock('@/services/api/notifications');
    let resolveLoad: (value: unknown) => void = () => undefined;
    NotificationsService.channelBell.mockImplementationOnce(() => new Promise((resolve) => { resolveLoad = resolve; }));
    const { ChannelBellMenu } = await import('../ChannelBellMenu');
    render(<ChannelBellMenu channelId="c1" />);
    fireEvent.click(screen.getByTestId('channel-bell-button'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('channel-bell-option-all'));
    });
    await act(async () => {
      resolveLoad({ channelId: 'c1', bell: 'highlights', subscribed: true });
    });
    expect(screen.getByTestId('channel-bell')).toHaveAttribute('data-bell', 'all');
  });
});
