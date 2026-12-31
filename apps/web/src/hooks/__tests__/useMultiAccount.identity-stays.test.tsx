import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { MultiAccountProvider, useMultiAccount } from '../useMultiAccount';
import { switchChannel, switchUserAccount } from '@/lib/actions/multi-account';
import { readSessionInfo, refreshSessionChannels } from '@/lib/channels/session-refresh';
import { fetchChannelAccess } from '@/lib/channels/access';
import { fetchAuthAccounts, switchAuthAccount } from '@/lib/auth/auth-accounts';
import { ACTING_AS_KEY, AUTH_ACTIVE_KEY, readActingAs } from '@/lib/auth/acting-as';

jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn(), push: jest.fn() }) }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ lang: 'en', t: { errors: {} } }) }));
jest.mock('@/lib/runtime-config', () => ({ getAuthUrl: () => 'https://auth.example' }));
jest.mock('@/lib/logger-client', () => ({ logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('@/lib/channels/session-refresh', () => ({ readSessionInfo: jest.fn(), refreshSessionChannels: jest.fn() }));
jest.mock('@/lib/actions/multi-account', () => ({ switchUserAccount: jest.fn(async () => ({ needsRedirect: false })), switchChannel: jest.fn() }));
jest.mock('@/lib/channels/access', () => ({ ...jest.requireActual('@/lib/channels/access'), fetchChannelAccess: jest.fn() }));
jest.mock('@/lib/auth/auth-accounts', () => ({
  ...jest.requireActual('@/lib/auth/auth-accounts'),
  fetchAuthAccounts: jest.fn(async () => []),
  switchAuthAccount: jest.fn(async () => true),
}));

const channel = (id: string, isMain = false) => ({ id, userId: 'a', name: id, isMain, role: 'owner' });
const all = [channel('main', true), channel('second')];

function session(userId: string, active: string | null = null, accountIds = ['a', 'b']) {
  return {
    user: { id: userId, email: `${userId}@example.test`, displayName: `Name ${userId}`, channel: all.find((c) => c.id === active) ?? null, channels: all },
    accounts: accountIds.map((id) => ({ userId: id, email: `${id}@example.test`, displayName: `Name ${id}`, isActive: id === userId, channelsCount: 2 })),
  };
}
const authAccounts = (active: string) => ['a', 'b'].map((userId) => ({ userId, email: '', isActive: userId === active }));

const wrapper = ({ children }: { children: ReactNode }) => <MultiAccountProvider>{children}</MultiAccountProvider>;
const open = async () => {
  const page = renderHook(() => useMultiAccount(), { wrapper });
  await waitFor(() => expect(page.result.current.loading).toBe(false));
  return page;
};
/** What another tab's write looks like here */
const otherTab = (value: object | null) => act(async () => {
  const newValue = value && JSON.stringify(value);
  if (newValue) localStorage.setItem(ACTING_AS_KEY, newValue);
  else localStorage.removeItem(ACTING_AS_KEY);
  window.dispatchEvent(new StorageEvent('storage', { key: ACTING_AS_KEY, newValue }));
});

describe('MultiAccountProvider: who the page acts as', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    (fetchAuthAccounts as jest.Mock).mockResolvedValue([]);
    (switchAuthAccount as jest.Mock).mockResolvedValue(true);
    (fetchChannelAccess as jest.Mock).mockResolvedValue(all);
  });

  it('a list without the active channel is settled by the server; until it says otherwise the channel stays', async () => {
    (readSessionInfo as jest.Mock).mockResolvedValue(session('a', 'second'));
    (refreshSessionChannels as jest.Mock).mockResolvedValue(session('a', 'second'));
    (fetchChannelAccess as jest.Mock).mockResolvedValue([all[0]]);
    const { result } = await open();
    await waitFor(() => expect(refreshSessionChannels).toHaveBeenCalled());
    expect(result.current.user?.channel?.id).toBe('second');
  });

  it('a failed reload keeps who the page acts as', async () => {
    (readSessionInfo as jest.Mock).mockResolvedValue(session('a', 'second'));
    const { result } = await open();
    (readSessionInfo as jest.Mock).mockRejectedValue(new Error('offline'));
    await act(() => result.current.refresh());
    expect(result.current.user?.channel?.id).toBe('second');
    expect(readActingAs()).toMatchObject({ userId: 'a', channelId: 'second' });
  });

  it('follows a channel switch, an account switch and a sign-out made in another tab', async () => {
    (readSessionInfo as jest.Mock).mockResolvedValue(session('a', 'main'));
    const { result } = await open();
    (readSessionInfo as jest.Mock).mockResolvedValue(session('a', null));
    await otherTab({ userId: 'a', channelId: null, name: 'Name a' });
    await waitFor(() => expect(result.current.user?.channel).toBeNull());
    (readSessionInfo as jest.Mock).mockResolvedValue(session('b', null));
    await otherTab({ userId: 'b', channelId: null, name: 'Name b' });
    await waitFor(() => expect(result.current.user?.id).toBe('b'));
    expect(result.current.lostAccount).toBeNull();
    (readSessionInfo as jest.Mock).mockResolvedValue(null);
    await otherTab(null);
    await waitFor(() => expect(result.current.user).toBeNull());
  });

  it('tells the other tabs of a switch made here', async () => {
    (readSessionInfo as jest.Mock).mockResolvedValue(session('a', 'main'));
    const { result } = await open();
    expect(readActingAs()?.channelId).toBe('main');
    (readSessionInfo as jest.Mock).mockResolvedValue(session('a', 'second'));
    await act(async () => { await result.current.switchToChannel('second'); });
    expect(switchChannel).toHaveBeenCalledWith('second');
    expect(readActingAs()?.channelId).toBe('second');
  });

  it('a new tab does not undo a switch the auth server never heard of', async () => {
    (fetchAuthAccounts as jest.Mock).mockResolvedValue(authAccounts('a'));
    (readSessionInfo as jest.Mock).mockResolvedValue(session('a'));
    const first = await open();
    (switchAuthAccount as jest.Mock).mockResolvedValue(false);
    (readSessionInfo as jest.Mock).mockResolvedValue(session('b'));
    await act(() => first.result.current.switchAccount('b'));
    first.unmount();
    (switchUserAccount as jest.Mock).mockClear();

    sessionStorage.clear(); // a new tab
    const second = await open();
    expect(switchUserAccount).not.toHaveBeenCalled();
    expect(second.result.current.user?.id).toBe('b');
  });

  it('still follows a switch made in another app since the last visit', async () => {
    localStorage.setItem(AUTH_ACTIVE_KEY, 'a');
    (fetchAuthAccounts as jest.Mock).mockResolvedValue(authAccounts('b'));
    (readSessionInfo as jest.Mock).mockResolvedValueOnce(session('a')).mockResolvedValue(session('b'));
    const { result } = await open();
    expect(switchUserAccount).toHaveBeenCalledWith('b', expect.any(String));
    expect(result.current.user?.id).toBe('b');
  });

  it('says so when the account in use was signed out elsewhere', async () => {
    localStorage.setItem(ACTING_AS_KEY, JSON.stringify({ userId: 'a', channelId: null, name: 'Name a' }));
    (readSessionInfo as jest.Mock).mockResolvedValue(session('b', null, ['b']));
    const { result } = await open();
    expect(result.current.lostAccount).toEqual({ name: 'Name a' });
    act(() => result.current.dismissLostAccount?.());
    expect(result.current.lostAccount).toBeNull();
  });
});
