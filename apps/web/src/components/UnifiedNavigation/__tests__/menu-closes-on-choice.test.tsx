/**
 * The header stays mounted through a channel switch or a new channel (#1058), so the account menu
 * closes itself once the choice is made; a refused switch keeps it open.
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { UnifiedNavigation } from '..';

const mockEN = jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS;
const mockSwitch = jest.fn();
const mockCreate = jest.fn();
const mockLogout = jest.fn();
const mockLogoutAll = jest.fn();
let mockMultiAccountError: string | null = null;
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: mockEN, lang: 'en', dir: 'ltr', isRTL: false }) }));
const mockChannel = { id: 'ch1', name: 'Community Corner', userId: 'u1', isMain: true, role: 'owner' };
const mockUser = { id: 'u1', email: 'amina@example.com', displayName: 'Amina', channel: mockChannel, channels: [mockChannel] };
jest.mock('@/hooks/useMultiAccount', () => ({
  useMultiAccount: () => ({
    user: mockUser,
    accounts: [
      { userId: 'u1', email: 'amina@example.com', displayName: 'Amina', isActive: true, channelsCount: 1 },
      { userId: 'u2', email: 'bilal@example.com', displayName: 'Bilal', isActive: false, channelsCount: 0 },
    ],
    loading: false,
    error: mockMultiAccountError,
    addAccount: jest.fn(),
    switchAccount: jest.fn(),
    removeAccount: jest.fn(),
    switchToChannel: (...a: unknown[]) => mockSwitch(...a),
    createChannel: (...a: unknown[]) => mockCreate(...a),
    creatingChannel: false,
    reloadChannels: jest.fn(),
    logout: (...a: unknown[]) => mockLogout(...a),
    logoutAll: (...a: unknown[]) => mockLogoutAll(...a),
  }),
}));
jest.mock('@/hooks/useCreatorAccess', () => ({
  useCreatorAccess: () => ({ status: 'ready', access: { canUpload: true, canCreateChannel: true, channelsOwned: 1, maxChannels: 3, termsAccepted: true } }),
  mayCreateChannel: () => true,
  needsCreatorTerms: () => false,
  refreshCreatorAccess: jest.fn(),
}));
jest.mock('@/components/AuthProvider/authContext', () => ({ useOptionalAuth: () => ({ user: { roles: [] } }) }));
jest.mock('@/lib/api/profiles-client', () => ({ fetchProfile: jest.fn().mockResolvedValue(true) }));
jest.mock('@/lib/actions', () => ({ login: jest.fn() }));
jest.mock('@/lib/runtime-config', () => ({ getAuthProfileUrl: () => 'https://profile.test', getAuthUrl: () => 'https://auth.test', getCmsUrl: () => 'https://cms.test', getWwwUrl: () => 'https://www.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock('@/lib/channels/invites-count', () => ({ useChannelInviteCount: () => 0, CHANNEL_INVITES_CHANGED: 'x' }));

beforeEach(() => {
  jest.clearAllMocks();
  mockMultiAccountError = null;
});

const openSwitcher = async () => {
  render(<UnifiedNavigation />);
  fireEvent.click(screen.getByTestId('nav-menu-trigger'));
  fireEvent.click(await screen.findByTestId('nav-switch-channel'));
};

it.each([['nav-channel-option-none', null], ['nav-channel-option', 'ch1']] as const)('closes after choosing %s', async (testId, id) => {
  mockSwitch.mockResolvedValue(true);
  await openSwitcher();
  await act(async () => { fireEvent.click(screen.getByTestId(testId)); });
  expect(mockSwitch).toHaveBeenCalledWith(id);
  expect(screen.queryByTestId('nav-menu')).toBeNull();
});

it('drops a half filled create form when another identity is chosen', async () => {
  mockSwitch.mockResolvedValue(true);
  await openSwitcher();
  fireEvent.click(screen.getByTestId('nav-create-channel'));
  fireEvent.change(document.getElementById('nav-new-channel-name')!, { target: { value: 'Noor' } });
  await act(async () => { fireEvent.click(screen.getByTestId('nav-channel-option-none')); });
  fireEvent.click(screen.getByTestId('nav-menu-trigger'));
  fireEvent.click(await screen.findByTestId('nav-switch-channel'));
  expect(document.getElementById('nav-new-channel-name')).toBeNull();
  fireEvent.click(screen.getByTestId('nav-create-channel'));
  expect(document.getElementById('nav-new-channel-name')).toHaveValue('');
});

it('stays open when the switch is refused', async () => {
  mockSwitch.mockResolvedValue(false);
  await openSwitcher();
  await act(async () => { fireEvent.click(screen.getByTestId('nav-channel-option-none')); });
  expect(screen.getByTestId('nav-menu')).toBeInTheDocument();
});

it('closes after creating a channel, and stays open when it was not created', async () => {
  mockCreate.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'ch2' });
  await openSwitcher();
  fireEvent.click(screen.getByTestId('nav-create-channel'));
  const name = document.getElementById('nav-new-channel-name') as HTMLInputElement;
  fireEvent.change(name, { target: { value: 'Noor' } });
  await act(async () => { fireEvent.keyDown(name, { key: 'Enter' }); });
  expect(screen.getByTestId('nav-menu')).toBeInTheDocument();
  await act(async () => { fireEvent.keyDown(name, { key: 'Enter' }); });
  expect(screen.queryByTestId('nav-menu')).toBeNull();
});

it('keeps the menu open and shows maintenance error when logout or logoutAll returns false', async () => {
  mockLogout.mockResolvedValueOnce(false);
  mockLogoutAll.mockResolvedValueOnce(false);
  mockMultiAccountError = mockEN.errors.signOutMaintenance;

  render(<UnifiedNavigation />);
  fireEvent.click(screen.getByTestId('nav-menu-trigger'));
  await act(async () => { fireEvent.click(screen.getByTestId('nav-sign-out')); });
  expect(screen.getByTestId('nav-menu')).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent(mockEN.errors.signOutMaintenance);

  fireEvent.click(screen.getByTestId('nav-sign-out-all'));
  await act(async () => { fireEvent.click(screen.getByTestId('nav-sign-out-all-confirm')); });
  expect(screen.getByTestId('nav-menu')).toBeInTheDocument();
});
