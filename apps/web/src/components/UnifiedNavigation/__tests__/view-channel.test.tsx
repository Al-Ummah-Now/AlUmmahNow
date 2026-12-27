/** A signed-in person opens their own channel's page from the account menu in one step, acting as it or not. */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { UnifiedNavigation } from '..';
import { requestAccountMenu } from '@/lib/navigation/account-menu-events';

const EN = jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS;
const AR = jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS;
let lang: 'en' | 'ar' = 'en';
let user: Record<string, unknown>;
const mockSwitch = jest.fn();

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: lang === 'ar' ? AR : EN, lang, isRTL: lang === 'ar' }) }));
jest.mock('@/hooks/useMultiAccount', () => ({
  useMultiAccount: () => ({
    user, accounts: [{ userId: 'u1', email: 'a@test.local', displayName: 'Amina', isActive: true, channelsCount: 2 }],
    loading: false, error: null, addAccount: jest.fn(), switchAccount: jest.fn(), removeAccount: jest.fn(),
    switchToChannel: mockSwitch, createChannel: jest.fn(), creatingChannel: false, reloadChannels: jest.fn(), logout: jest.fn(), logoutAll: jest.fn(),
  }),
}));
jest.mock('@/hooks/useCreatorAccess', () => ({ useCreatorAccess: () => ({ status: 'loading' }), mayCreateChannel: () => false, refreshCreatorAccess: jest.fn() }));
jest.mock('@/components/AuthProvider/authContext', () => ({ useOptionalAuth: () => ({ user: { roles: [] } }) }));
jest.mock('@/lib/api/profiles-client', () => ({ fetchProfile: jest.fn(() => Promise.resolve()) }));
jest.mock('@/lib/actions', () => ({ login: jest.fn() }));
jest.mock('@/lib/runtime-config', () => ({ getAuthProfileUrl: () => 'https://p.test', getAuthUrl: () => 'https://a.test', getCmsUrl: () => 'https://c.test', getWwwUrl: () => 'https://w.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock('@/lib/channels/invites-count', () => ({ useChannelInviteCount: () => 0, CHANNEL_INVITES_CHANGED: 'x' }));

const second = { id: 'ch2', name: 'Second', userId: 'u1', isMain: false, role: 'owner' };
const main = { id: 'ch1', name: 'Main', userId: 'u1', isMain: true, role: 'owner' };
const managed = { id: 'ch3', name: 'Managed', userId: 'u9', isMain: true, role: 'editor' };
const signedIn = (channel: unknown, channels: unknown[]) => { user = { id: 'u1', email: 'a@test.local', displayName: 'Amina', channel, channels }; };
const openMenu = (view?: 'channels') => {
  render(<UnifiedNavigation />);
  act(() => requestAccountMenu({ open: true, ...(view ? { view } : {}) }));
};
beforeEach(() => mockSwitch.mockClear());

it.each([['en', 'View channel'], ['ar', 'عرض القناة']] as const)('as yourself: your main channel (%s)', (l, words) => {
  lang = l;
  signedIn(null, [managed, second, main]);
  openMenu();
  const link = screen.getByTestId('nav-view-channel');
  expect(link).toHaveTextContent(words);
  expect(link).toHaveAttribute('href', `/${l}/channels/ch1`);
});

it('acting as a channel: that channel', () => {
  lang = 'en';
  signedIn(second, [main, second]);
  openMenu();
  expect(screen.getByTestId('nav-view-channel')).toHaveAttribute('href', '/en/channels/ch2');
});

it('without a channel of your own there is nothing to open', () => {
  signedIn(null, []);
  openMenu();
  expect(screen.queryByTestId('nav-view-channel')).toBeNull();
});

it('each channel in the switcher has its own link beside the row that switches', () => {
  lang = 'en';
  signedIn(null, [main, second]);
  openMenu('channels');
  const links = screen.getAllByTestId('nav-channel-view');
  expect(links.map((a) => [a.getAttribute('href'), a.getAttribute('aria-label')])).toEqual([['/en/channels/ch1', 'View channel: Main'], ['/en/channels/ch2', 'View channel: Second']]);
  // `data-channel-id` marks the row that switches, and only it
  expect(document.querySelectorAll('[data-channel-id="ch2"]')).toHaveLength(1);
  links[1]!.addEventListener('click', (e) => e.preventDefault());
  fireEvent.click(links[1]!);
  // Looking at a channel does not change who you act as
  expect(mockSwitch).not.toHaveBeenCalled();
});

it('the row itself still switches', () => {
  signedIn(null, [main, second]);
  openMenu('channels');
  fireEvent.click(screen.getAllByTestId('nav-channel-option')[1]!);
  expect(mockSwitch).toHaveBeenCalledWith('ch2');
});
