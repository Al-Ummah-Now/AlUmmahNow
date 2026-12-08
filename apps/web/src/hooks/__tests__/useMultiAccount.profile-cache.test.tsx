/**
 * #303: the shared profile copy (lib/api/profile-cache) never outlives the session it was read in:
 * sign-out, signing every account out, switching account and removing one all drop it.
 */
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { MultiAccountProvider, useMultiAccount } from '../useMultiAccount';
import { readSessionInfo } from '@/lib/channels/session-refresh';
import { EN_TRANSLATIONS, AR_TRANSLATIONS } from '@al-ummah/shared-types';
import { invalidateProfile, peekProfile, primeProfile } from '@/lib/api/profile-cache';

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
  switchUserAccount: jest.fn(async () => ({ needsRedirect: false, redirectPath: null })),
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
  switchAuthAccount: jest.fn(async () => true),
  switchPlan: () => 'local',
}));

const wrapper = ({ children }: { children: ReactNode }) => <MultiAccountProvider>{children}</MultiAccountProvider>;

const seededSession = {
  user: { id: 'u1', email: 'u1@example.com', displayName: 'User One', channel: null, channels: [] },
  accounts: [
    { userId: 'u1', email: 'u1@example.com', displayName: 'User One', isActive: true, channelsCount: 0, hasLocalSession: true },
    { userId: 'u2', email: 'u2@example.com', displayName: 'User Two', isActive: false, channelsCount: 0, hasLocalSession: true },
  ],
};

const seedProfiles = () => {
  primeProfile({ id: 'u1', email: 'u1@example.com', firstName: 'One', lastName: '' });
  primeProfile({ id: 'u2', email: 'u2@example.com', firstName: 'Two', lastName: '' });
};

describe('the shared profile copy ends with the session', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    invalidateProfile();
    mockLang = 'en';
    (readSessionInfo as jest.Mock).mockResolvedValue(seededSession);
    mockLogoutCurrentAccount.mockResolvedValue({ signOutUrl: null, maintenance: false });
    mockLogoutAllAccounts.mockResolvedValue({ signOutUrl: null, maintenance: false });
    mockRemoveUserAccount.mockResolvedValue({ maintenance: false });
  });

  it.each([
    ['sign-out', (h: ReturnType<typeof useMultiAccount>) => h.logout()],
    ['sign out of every account', (h: ReturnType<typeof useMultiAccount>) => h.logoutAll(true)],
    ['account switch', (h: ReturnType<typeof useMultiAccount>) => h.switchAccount('u2')],
    ['account removal', (h: ReturnType<typeof useMultiAccount>) => h.removeAccount('u2')],
  ])('%s forgets every profile read before it', async (_name, run) => {
    const { result } = renderHook(() => useMultiAccount(), { wrapper });
    await waitFor(() => expect(result.current.user?.id).toBe('u1'));
    seedProfiles();
    expect(peekProfile('u1')).toBeDefined();
    await act(async () => { await run(result.current); });
    expect(peekProfile('u1')).toBeUndefined();
    expect(peekProfile('u2')).toBeUndefined();
  });

  it('a sign-out stopped by maintenance keeps the copy (still signed in)', async () => {
    mockLogoutCurrentAccount.mockResolvedValue({ signOutUrl: null, maintenance: true });
    const { result } = renderHook(() => useMultiAccount(), { wrapper });
    await waitFor(() => expect(result.current.user?.id).toBe('u1'));
    seedProfiles();
    await act(async () => { await result.current.logout(); });
    expect(peekProfile('u1')).toBeDefined();
  });
});
