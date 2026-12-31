/** @jest-environment node */
/**
 * Who a person acts as (their own profile, or one channel) changes only when they change it, or when
 * they really lost the channel. Each request here reads the cookies the browser sent with it and
 * writes to the browser's jar when it answers, so requests that overlap behave as in a browser.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const browser = new Map<string, string>();
const requests = new AsyncLocalStorage<Map<string, string>>();

/** One request: it sees the cookies as they were when it was sent. */
function request<T>(run: () => Promise<T>): Promise<T> {
  return requests.run(new Map(browser), run);
}

jest.mock('next/headers', () => ({
  cookies: async () => {
    const jar = requests.getStore();
    if (!jar) throw new Error('outside a request');
    return {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) as string } : undefined),
      set: (name: string, value: string, options?: { maxAge?: number }) => {
        for (const target of [jar, browser]) {
          if (options?.maxAge === 0) target.delete(name);
          else target.set(name, value);
        }
      },
      delete: (name: string) => { jar.delete(name); browser.delete(name); },
    };
  },
}));

const apiRequestServer = jest.fn();
jest.mock('../../api/api-client', () => ({
  apiRequestServer: (...args: unknown[]) => apiRequestServer(...args),
  buildApiUrl: (p: string) => `https://api.example${p}`,
  buildQueryParams: () => '',
}));
jest.mock('../openauth-client', () => ({ getOpenAuthClient: jest.fn() }));
jest.mock('../../auth', () => ({ subjects: {} }));
jest.mock('@/lib/logger-server', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), trace: jest.fn() } }));

import { SessionManager } from '../session-manager';

type Ch = { id: string; userId: string; name: string; isMain: boolean; role?: string };
const channel = (id: string, isMain = false, extra: Partial<Ch> = {}): Ch => ({ id, userId: 'u1', name: `Channel ${id}`, isMain, role: 'owner', ...extra });
const user = (id: string) => ({ id, email: `${id}@example.com`, displayName: id, createdAt: '', updatedAt: '' });

let channels: Ch[];
let profileName: string;
/** What the API says about the channel asked for by itself; undefined: an API that does not answer it */
let access: ((id: string) => boolean) | undefined;
let profileGate: Promise<void>;
let listGate: Promise<void>;

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

async function actingAs(): Promise<string | null> {
  return request(async () => (await SessionManager.getActiveSession())?.channelId ?? null);
}
const choose = (id: string | null) => request(() => SessionManager.setActiveChannel(id));
const refreshList = () => request(() => SessionManager.loadUserChannels('u1'));

beforeEach(async () => {
  browser.clear();
  profileName = 'First name';
  access = undefined;
  profileGate = Promise.resolve();
  listGate = Promise.resolve();
  channels = [channel('main', true), channel('second')];
  apiRequestServer.mockReset();
  apiRequestServer.mockImplementation(async (opts: { url: string }, getAuth: () => Promise<{ userId: string }>) => {
    // What this call waits for is fixed when it is sent
    const [profileWait, listWait] = [profileGate, listGate];
    await getAuth();
    if (opts.url.endsWith('/api/profile')) {
      await profileWait;
      return { profile: { displayName: profileName, avatarUrl: 'https://img/new.png' } };
    }
    const answer = channels;
    await listWait;
    const confirm = new URL(opts.url).searchParams.get('confirm');
    return { data: answer, ...(confirm && access ? { confirmed: { id: confirm, access: access(confirm) } } : {}) };
  });
  await request(() => SessionManager.addAccount({ accessToken: 'tok', refreshToken: 'r' }, user('u1')));
});

describe('the identity a person chose stays', () => {
  it('starts on the main channel at the first sign-in', async () => {
    expect(await actingAs()).toBe('main');
  });

  it('own profile stays when the channel list is loaded again', async () => {
    await choose(null);
    await refreshList();
    expect(await actingAs()).toBeNull();
  });

  it('a switch made while the channel list loads is kept', async () => {
    const slow = gate();
    listGate = slow.wait;
    channels = [channel('main', true, { name: 'Renamed' }), channel('second')];
    const loading = refreshList();
    await new Promise((resolve) => setTimeout(resolve, 5)); // the load has read its cookies and is waiting
    listGate = Promise.resolve();
    await choose('second');
    slow.open();
    await loading;
    expect(await actingAs()).toBe('second');
  });

  it('a switch made while the profile loads is kept', async () => {
    const slow = gate();
    profileGate = slow.wait;
    profileName = 'New name';
    const loading = request(() => SessionManager.loadUserProfile('u1'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await choose('second');
    slow.open();
    await loading;
    expect(await actingAs()).toBe('second');
  });

  it('one list answer without the chosen channel does not move the person to another channel', async () => {
    await choose('second');
    channels = [channel('main', true)];
    await refreshList();
    expect(await actingAs()).toBe('second');
    access = () => true;
    await refreshList();
    expect(await actingAs()).toBe('second');
  });

  it('a list that cannot be read changes nothing', async () => {
    await choose('second');
    apiRequestServer.mockRejectedValue(new Error('unavailable'));
    await refreshList();
    expect(await actingAs()).toBe('second');
  });

  it('confirmed loss of access: the own profile, never another channel, and the person is told until they choose', async () => {
    const told = () => request(async () => (await SessionManager.getActiveSession())?.lostChannel ?? null);
    await choose('second');
    channels = [channel('main', true)];
    access = (id) => id === 'main';
    await refreshList();
    expect(await actingAs()).toBeNull();
    expect(await told()).toMatchObject({ id: 'second', name: 'Channel second' });

    // The access coming back does not switch them back by itself
    channels = [channel('main', true), channel('second')];
    access = () => true;
    await refreshList();
    expect(await actingAs()).toBeNull();

    await choose('second');
    expect(await actingAs()).toBe('second');
    expect(await told()).toBeNull();
  });

  it('a loss found by an old load does not touch a choice made meanwhile', async () => {
    await choose('second');
    const slow = gate();
    listGate = slow.wait;
    access = (id) => id === 'main';
    channels = [channel('main', true)];
    const loading = refreshList();
    await new Promise((resolve) => setTimeout(resolve, 5));
    listGate = Promise.resolve();
    await choose('main');
    slow.open();
    await loading;
    expect(await actingAs()).toBe('main');
  });

  it('a load from before an account switch does not bring the other account back', async () => {
    await request(() => SessionManager.addAccount({ accessToken: 'tok2', refreshToken: 'r2' }, user('u2')));
    await request(() => SessionManager.setActiveAccount('u1'));
    await choose('second');
    const slow = gate();
    profileGate = slow.wait;
    profileName = 'New name';
    const loading = Promise.all(['u1', 'u2'].map((id) => request(() => SessionManager.loadUserProfile(id))));
    await new Promise((resolve) => setTimeout(resolve, 5));
    profileGate = Promise.resolve();
    await request(() => SessionManager.setActiveAccount('u2'));
    slow.open();
    await loading;
    expect(await request(async () => (await SessionManager.getActiveSession())?.userId)).toBe('u2');
    await request(() => SessionManager.setActiveAccount('u1'));
    expect(await actingAs()).toBe('second');
  });

  it('a session from before the choice was stored keeps its channel and its own profile', async () => {
    for (const [name, value] of browser) {
      if (name.includes('.choice.')) browser.delete(name);
      if (name.includes('.meta.')) browser.set(name, JSON.stringify({ ...JSON.parse(value), activeChannelId: 'second' }));
    }
    await refreshList();
    expect(await actingAs()).toBe('second');
    for (const [name, value] of browser) {
      if (name.includes('.meta.')) browser.set(name, JSON.stringify({ ...JSON.parse(value), activeChannelId: null }));
    }
    await refreshList();
    expect(await actingAs()).toBeNull();
  });

  it('own profile stays when the account is left and chosen again', async () => {
    await choose(null);
    await request(() => SessionManager.addAccount({ accessToken: 'tok2', refreshToken: 'r2' }, user('u2')));
    await request(() => SessionManager.setActiveAccount('u1'));
    expect(await actingAs()).toBeNull();
  });

  it('own profile and a managed channel stay when the person signs in again', async () => {
    await choose(null);
    await request(() => SessionManager.addAccount({ accessToken: 'tok2', refreshToken: 'r2' }, user('u1')));
    expect(await actingAs()).toBeNull();

    channels = [...channels, channel('managed', false, { userId: 'u9', role: 'editor' })];
    await refreshList();
    await choose('managed');
    await request(() => SessionManager.addAccount({ accessToken: 'tok3', refreshToken: 'r3' }, user('u1')));
    expect(await actingAs()).toBe('managed');
  });
});
