import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { MultiAccountProvider, useMultiAccount } from '../useMultiAccount';
import { readSessionInfo } from '@/lib/channels/session-refresh';
import { stopWebPushOnSignOut } from '@/lib/push/web-push';
import { EN_TRANSLATIONS, AR_TRANSLATIONS } from '@al-ummah/shared-types';

const router = { refresh: jest.fn(), push: jest.fn(), replace: jest.fn() };
const mockConfirm = jest.fn(async () => true);
let mockLang: 'en' | 'ar' = 'en';

jest.mock('next/navigation', () => ({ useRouter: () => router }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ lang: mockLang, t: mockLang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS }),
}));
jest.mock('@/components/ui/confirm-dialog', () => ({
  useConfirm: () => ({ confirm: (...args: unknown[]) => mockConfirm(...(args as [])) }),
}));
jest.mock('@/lib/runtime-config', () => ({ getAuthUrl: () => 'https://auth.example' }));
jest.mock('@/lib/logger-client', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('@/lib/push/web-push', () => ({ stopWebPushOnSignOut: jest.fn(async () => undefined) }));
jest.mock('@/lib/channels/session-refresh', () => ({ readSessionInfo: jest.fn(), refreshSessionChannels: jest.fn() }));

const mockRemoveUserAccount = jest.fn();
const mockLogoutCurrentAccount = jest.fn();
const mockLogoutAllAccounts = jest.fn();
jest.mock('@/lib/actions/multi-account', () => ({
  addUserAccount: jest.fn(),
  switchUserAccount: jest.fn(),
  removeUserAccount: (...args: unknown[]) => mockRemoveUserAccount(...(args as [])),
  switchChannel: jest.fn(),
  reloadActiveProfile: jest.fn(),
  createChannelForActiveUserResult: jest.fn(),
  logoutCurrentAccount: (...args: unknown[]) => mockLogoutCurrentAccount(...(args as [])),
  logoutAllAccounts: (...args: unknown[]) => mockLogoutAllAccounts(...(args as [])),
}));

jest.mock('@/lib/auth/auth-accounts', () => ({
  ...jest.requireActual('@/lib/auth/auth-accounts'),
  fetchAuthAccounts: jest.fn(async () => []),
  removeAuthAccount: jest.fn(async () => true),
}));

const wrapper = ({ children }: { children: ReactNode }) => <MultiAccountProvider>{children}</MultiAccountProvider>;

const seededSession = {
  user: { id: 'u1', email: 'u1@example.com', displayName: 'User One', channel: null, channels: [] },
  accounts: [
    { userId: 'u1', email: 'u1@example.com', displayName: 'User One', isActive: true, channelsCount: 0, hasLocalSession: true },
    { userId: 'u2', email: 'u2@example.com', displayName: 'User Two', isActive: false, channelsCount: 0, hasLocalSession: true },
  ],
};

describe('useMultiAccount fail-closed maintenance handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLang = 'en';
    (readSessionInfo as jest.Mock).mockResolvedValue(seededSession);
  });

  it('sets localized maintenance error and keeps user/accounts when logoutCurrentAccount, logoutAllAccounts, or removeUserAccount returns maintenance', async () => {
    mockLogoutCurrentAccount.mockResolvedValue({ signOutUrl: null, maintenance: true });
    mockLogoutAllAccounts.mockResolvedValue({ signOutUrl: null, maintenance: true });
    mockRemoveUserAccount.mockResolvedValue({ maintenance: true });

    const { result, rerender } = renderHook(() => useMultiAccount(), { wrapper });
    await waitFor(() => expect(result.current.user?.id).toBe('u1'));

    let ok = true;
    await act(async () => { ok = await result.current.logout(); });
    expect(ok).toBe(false);
    expect(result.current.user?.id).toBe('u1');
    expect(result.current.accounts).toHaveLength(2);
    expect(result.current.error).toBe(EN_TRANSLATIONS.errors.signOutMaintenance);

    mockLang = 'ar';
    rerender();
    await act(async () => { ok = await result.current.logoutAll(true); });
    expect(ok).toBe(false);
    expect(result.current.user?.id).toBe('u1');
    expect(result.current.error).toBe(AR_TRANSLATIONS.errors.signOutMaintenance);

    mockLang = 'en';
    rerender();
    await act(async () => { ok = await result.current.removeAccount('u2'); });
    expect(ok).toBe(false);
    expect(result.current.error).toBe(EN_TRANSLATIONS.errors.signOutMaintenance);
  });

  it('waits for stopWebPushOnSignOut before calling logoutCurrentAccount and logoutAllAccounts', async () => {
    const order: string[] = [];
    (stopWebPushOnSignOut as jest.Mock).mockImplementation(async () => {
      order.push('stopWebPush:start');
      await Promise.resolve();
      order.push('stopWebPush:end');
    });
    mockLogoutCurrentAccount.mockImplementation(async () => {
      order.push('logoutCurrentAccount');
      return { signOutUrl: 'https://auth.example/logout', maintenance: false };
    });
    mockLogoutAllAccounts.mockImplementation(async () => {
      order.push('logoutAllAccounts');
      return { signOutUrl: 'https://auth.example/logout', maintenance: false };
    });

    const { result } = renderHook(() => useMultiAccount(), { wrapper });
    await waitFor(() => expect(result.current.user?.id).toBe('u1'));

    await act(async () => { await result.current.logout(); });
    expect(order).toEqual(['stopWebPush:start', 'stopWebPush:end', 'logoutCurrentAccount']);

    order.length = 0;
    await act(async () => { await result.current.logoutAll(true); });
    expect(order).toEqual(['stopWebPush:start', 'stopWebPush:end', 'logoutAllAccounts']);
  });
});
