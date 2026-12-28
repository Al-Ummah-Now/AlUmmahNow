import { fireEvent, render, screen } from '@testing-library/react';
import type { Channel } from '@al-ummah/shared-types';
import { ChannelCard } from '../ChannelCard';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: mockLang, dir: mockLang === 'ar' ? 'rtl' : 'ltr', isRTL: mockLang === 'ar' }),
}));
jest.mock('@/components/channelManagement/DeleteChannelDialog', () => ({ DeleteChannelDialog: () => null }));

const COVER = 'https://images.alummahnow.net/c_cover.jpeg';
const AVATAR = 'https://images.alummahnow.net/c_avatar.jpeg';
const channel = (over: Partial<Channel> = {}) => ({ id: 'ch1', name: 'Al Ummah Now', userId: 'u1', coverUrl: COVER, avatarUrl: AVATAR, ...over }) as Channel;
const noop = () => {};

describe.each(['en', 'ar'] as const)('channel card (%s)', (lang) => {
  beforeEach(() => { mockLang = lang; });

  it('shows the avatar on top of the cover', () => {
    render(<ChannelCard channel={channel()} onEdit={noop} onDelete={noop} onView={noop} />);
    expect(screen.getByTestId('channel-card-cover-image')).toHaveAttribute('src', COVER);
    expect(screen.getByTestId('channel-card-avatar-image')).toHaveAttribute('src', AVATAR);
  });

  it('shows the initial when there is no avatar, with or without a cover', () => {
    render(<ChannelCard channel={channel({ avatarUrl: undefined })} onEdit={noop} onDelete={noop} onView={noop} />);
    expect(screen.queryByTestId('channel-card-avatar-image')).toBeNull();
    expect(screen.getByTestId('channel-card-avatar')).toHaveTextContent('A');
    expect(screen.getByTestId('channel-card-cover-image')).toBeInTheDocument();
  });

  it('falls back to the initial when the avatar fails to load', () => {
    render(<ChannelCard channel={channel({ coverUrl: undefined })} onEdit={noop} onDelete={noop} onView={noop} />);
    expect(screen.queryByTestId('channel-card-cover-image')).toBeNull();
    fireEvent.error(screen.getByTestId('channel-card-avatar-image'));
    expect(screen.queryByTestId('channel-card-avatar-image')).toBeNull();
    expect(screen.getByTestId('channel-card-avatar')).toHaveTextContent('A');
  });

  it('puts the avatar at the start side of the card, which follows the page', () => {
    const { container } = render(<ChannelCard channel={channel()} onEdit={noop} onDelete={noop} onView={noop} />);
    expect(container.firstElementChild).toHaveAttribute('dir', lang === 'ar' ? 'rtl' : 'ltr');
    const classes = screen.getByTestId('channel-card-avatar').className.split(' ');
    expect(classes).toContain('start-3');
    expect(classes.some((c) => /^(left|right)-/.test(c))).toBe(false);
  });

  it('shows the counts in short, and says them in words to a screen reader', () => {
    render(<ChannelCard channel={channel({ subscribersCount: 1230, videosCount: 56 })} onEdit={noop} onDelete={noop} onView={noop} />);
    const [subscribers, videos] = Array.from(screen.getByTestId('channel-card-stats').children);
    const shown = (el: Element) => el.querySelector('span[aria-hidden="true"]')!.textContent;
    const said = (el: Element) => el.querySelector('.sr-only')!.textContent;
    expect([shown(subscribers), shown(videos)]).toEqual(lang === 'ar' ? ['١٫٢\u00a0ألف', '٥٦'] : ['1.2K', '56']);
    expect([said(subscribers), said(videos)]).toEqual(lang === 'ar' ? ['١٫٢\u00a0ألف مشترك', '٥٦ مرئيًا'] : ['1.2K subscribers', '56 videos']);
  });

  it('leaves a count of zero out, and the whole line when both are zero', () => {
    const { rerender } = render(<ChannelCard channel={channel({ subscribersCount: 0, videosCount: 1 })} onEdit={noop} onDelete={noop} onView={noop} />);
    expect(screen.getByTestId('channel-card-stats').children).toHaveLength(1);
    rerender(<ChannelCard channel={channel({ subscribersCount: 0 })} onEdit={noop} onDelete={noop} onView={noop} />);
    expect(screen.queryByTestId('channel-card-stats')).toBeNull();
  });
});
