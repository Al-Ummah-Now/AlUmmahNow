import { act, renderHook, waitFor } from '@testing-library/react';

let token: { accessToken: string | null; userId?: string } = { accessToken: null };
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthInfo: async () => ({ channelId: null, ...token }) }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

import { ACCOUNT_KEY, DEVICE_KEY, resetIslamicPrefs, syncIslamicPrefs, updateIslamicPrefs, useIslamicPrefs } from '../prefs';

const SAVED = { version: 0, enabled: false, cityId: null as string | null, calculationMethod: 'auto', asrMethod: 'standard', qiblaEnabled: true, hijriEnabled: true, hijriShiftDays: 0, ramadanMode: true };

/** /api/profile/islamic as the API behaves: optimistic version, 409 with what is stored */
function server(initial: Partial<typeof SAVED> = {}) {
  const state = { stored: { ...SAVED, ...initial }, puts: [] as Array<Record<string, unknown>>, down: false };
  const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
  global.fetch = jest.fn(async (_url: string, init: RequestInit) => {
    if (state.down) return answer(503, {});
    if (init.method === 'GET') return answer(200, { ...state.stored });
    const { version, ...patch } = JSON.parse(String(init.body)) as { version: number };
    state.puts.push(patch);
    if (version !== state.stored.version) return answer(409, { error: 'version_conflict', current: { ...state.stored } });
    state.stored = { ...state.stored, ...patch, version: version + 1 };
    return answer(200, { ...state.stored });
  }) as unknown as typeof fetch;
  return state;
}

const realFetch = global.fetch;
beforeEach(() => {
  window.localStorage.clear();
  resetIslamicPrefs();
  token = { accessToken: null };
});
afterAll(() => {
  global.fetch = realFetch;
});
const open = async () => {
  const hook = renderHook(() => useIslamicPrefs());
  await act(() => syncIslamicPrefs());
  return hook.result;
};

describe('signed out', () => {
  it('is off until the viewer turns it on, then lives on this device and is never sent', async () => {
    server();
    const result = await open();
    expect(result.current).toMatchObject({ ready: true, prefs: { enabled: false, pauseAtPrayer: false, qiblaEnabled: true } });
    act(() => updateIslamicPrefs({ enabled: true, cityId: '360630' }));
    expect(result.current.prefs).toMatchObject({ enabled: true, cityId: '360630' });
    expect(JSON.parse(window.localStorage.getItem(DEVICE_KEY)!)).toMatchObject({ enabled: true, cityId: '360630' });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('signed in', () => {
  beforeEach(() => {
    token = { accessToken: 'tok', userId: 'u1' };
  });

  it('shows the account’s choices, saves changes there, and keeps pausing on the device', async () => {
    const api = server({ version: 3, enabled: true, cityId: '104515' });
    const result = await open();
    expect(result.current).toMatchObject({ ready: true, prefs: { enabled: true, cityId: '104515' } });
    act(() => updateIslamicPrefs({ hijriShiftDays: -1 }));
    act(() => updateIslamicPrefs({ asrMethod: 'hanafi' }));
    expect(result.current.prefs).toMatchObject({ hijriShiftDays: -1, asrMethod: 'hanafi' });
    await waitFor(() => expect(api.stored).toMatchObject({ version: 5, hijriShiftDays: -1, asrMethod: 'hanafi' }));
    act(() => updateIslamicPrefs({ pauseAtPrayer: true }));
    expect(result.current.prefs.pauseAtPrayer).toBe(true);
    expect(api.puts).toEqual([{ hijriShiftDays: -1 }, { asrMethod: 'hanafi' }]);
    expect(JSON.parse(window.localStorage.getItem(DEVICE_KEY)!)).toMatchObject({ enabled: false, cityId: null, pauseAtPrayer: true });
  });

  it('keeps what another device saved meanwhile', async () => {
    const api = server({ version: 1, enabled: true });
    const result = await open();
    api.stored = { ...api.stored, version: 2, asrMethod: 'hanafi' };
    act(() => updateIslamicPrefs({ qiblaEnabled: false }));
    await waitFor(() => expect(api.stored).toMatchObject({ version: 3, qiblaEnabled: false, asrMethod: 'hanafi' }));
    await waitFor(() => expect(result.current.prefs).toMatchObject({ qiblaEnabled: false, asrMethod: 'hanafi' }));
    expect(result.current.saveFailed).toBe(false);
  });

  it('says when a change was not saved and shows what the account has', async () => {
    const api = server({ version: 1, enabled: true });
    const result = await open();
    api.down = true;
    act(() => updateIslamicPrefs({ enabled: false }));
    await waitFor(() => expect(result.current).toMatchObject({ saveFailed: true, prefs: { enabled: true } }));
  });

  it('gives a new account this device’s choices once', async () => {
    window.localStorage.setItem(DEVICE_KEY, JSON.stringify({ enabled: true, cityId: '360630', pauseAtPrayer: true }));
    const api = server();
    await open();
    await waitFor(() => expect(api.stored).toMatchObject({ version: 1, enabled: true, cityId: '360630' }));
    expect(api.puts[0]).not.toHaveProperty('pauseAtPrayer');
  });

  it('never shows one person’s choices to the next', async () => {
    server({ version: 2, enabled: true, cityId: '104515' });
    const result = await open();
    expect(JSON.parse(window.localStorage.getItem(ACCOUNT_KEY)!)).toMatchObject({ userId: 'u1' });
    token = { accessToken: null };
    await act(() => syncIslamicPrefs());
    expect(result.current).toMatchObject({ ready: true, prefs: { enabled: false, cityId: null } });
    expect(window.localStorage.getItem(ACCOUNT_KEY)).toBeNull();
  });
});
