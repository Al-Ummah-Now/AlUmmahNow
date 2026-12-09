/** @jest-environment node */
/**
 * #277: per-isolate short-TTL cache for the signed-in user's own profile in web SSR.
 * Verifies TTL reuse/expiry, strict per-user & per-token isolation, null/error bypass,
 * invalidation on edits, in-flight race safety, and bounded memory.
 */
import type { Profile } from '@/interfaces';
import {
  clearServerProfileCache,
  invalidateServerProfile,
  readServerProfile,
  SERVER_PROFILE_MAX_ENTRIES,
  SERVER_PROFILE_TTL_MS,
} from '../server-profile-cache';

const profile = (id: string, firstName = 'Amina'): Profile => ({
  id,
  email: `${id}@test.local`,
  firstName,
  lastName: '',
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let clock = 5_000;
const now = () => clock;

beforeEach(() => {
  clearServerProfileCache();
  clock = 5_000;
});

describe('readServerProfile', () => {
  it('reuses a cached profile within TTL and reloads once expired', async () => {
    const load = jest.fn(async () => profile('u1', 'Amina'));
    const first = await readServerProfile('u1', 'tok-1', load, now);
    expect(first?.firstName).toBe('Amina');
    expect(load).toHaveBeenCalledTimes(1);

    clock += SERVER_PROFILE_TTL_MS - 1;
    const second = await readServerProfile('u1', 'tok-1', load, now);
    expect(second?.firstName).toBe('Amina');
    expect(load).toHaveBeenCalledTimes(1);

    clock += 1;
    await readServerProfile('u1', 'tok-1', load, now);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never leaks one user profile to another user', async () => {
    const loadA = jest.fn(async () => profile('u1', 'Amina'));
    const loadB = jest.fn(async () => profile('u2', 'Omar'));

    const [a, b] = await Promise.all([
      readServerProfile('u1', 'shared-or-distinct-token', loadA, now),
      readServerProfile('u2', 'shared-or-distinct-token', loadB, now),
    ]);
    expect(a?.id).toBe('u1');
    expect(a?.firstName).toBe('Amina');
    expect(b?.id).toBe('u2');
    expect(b?.firstName).toBe('Omar');
    expect(loadA).toHaveBeenCalledTimes(1);
    expect(loadB).toHaveBeenCalledTimes(1);
  });

  it('reads again when the access token changes for the same user', async () => {
    const load = jest.fn(async () => profile('u1', 'Amina'));
    await readServerProfile('u1', 'tok-old', load, now);
    await readServerProfile('u1', 'tok-refreshed', load, now);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent in-flight reads for the same user and token', async () => {
    const pending = deferred<Profile | null>();
    const load = jest.fn(() => pending.promise);
    const reads = [
      readServerProfile('u1', 'tok-1', load, now),
      readServerProfile('u1', 'tok-1', load, now),
      readServerProfile('u1', 'tok-1', load, now),
    ];
    pending.resolve(profile('u1', 'Amina'));
    const results = await Promise.all(reads);
    expect(load).toHaveBeenCalledTimes(1);
    expect(results.every((p) => p?.id === 'u1')).toBe(true);
  });

  it('never caches null (404), rejected reads, mismatched profile ids, or empty credentials', async () => {
    const nullLoad = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(profile('u1'));
    expect(await readServerProfile('u1', 'tok-1', nullLoad, now)).toBeNull();
    expect((await readServerProfile('u1', 'tok-1', nullLoad, now))?.id).toBe('u1');
    expect(nullLoad).toHaveBeenCalledTimes(2);

    clearServerProfileCache();
    const errLoad = jest.fn().mockRejectedValueOnce(new Error('upstream down')).mockResolvedValueOnce(profile('u1'));
    await expect(readServerProfile('u1', 'tok-1', errLoad, now)).rejects.toThrow('upstream down');
    expect((await readServerProfile('u1', 'tok-1', errLoad, now))?.id).toBe('u1');
    expect(errLoad).toHaveBeenCalledTimes(2);

    clearServerProfileCache();
    const wrongIdLoad = jest.fn().mockResolvedValue(profile('u2', 'Wrong'));
    await readServerProfile('u1', 'tok-1', wrongIdLoad, now);
    await readServerProfile('u1', 'tok-1', wrongIdLoad, now);
    expect(wrongIdLoad).toHaveBeenCalledTimes(2);

    const noTokenLoad = jest.fn(async () => profile('u1'));
    await readServerProfile('u1', '', noTokenLoad, now);
    await readServerProfile('u1', '', noTokenLoad, now);
    expect(noTokenLoad).toHaveBeenCalledTimes(2);
  });

  it('returns a copy so caller mutations do not poison the cached entry', async () => {
    const load = jest.fn(async () => profile('u1', 'Amina'));
    const first = await readServerProfile('u1', 'tok-1', load, now);
    first!.firstName = 'Tampered';
    const second = await readServerProfile('u1', 'tok-1', load, now);
    expect(second?.firstName).toBe('Amina');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('invalidating one user drops only that user and discards in-flight stale reads', async () => {
    const loadOther = jest.fn(async () => profile('u2', 'Omar'));
    await readServerProfile('u2', 'tok-2', loadOther, now);

    const pending = deferred<Profile | null>();
    const loadU1 = jest.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(profile('u1', 'Fresh'));
    const stalePromise = readServerProfile('u1', 'tok-1', loadU1, now);
    invalidateServerProfile('u1');
    pending.resolve(profile('u1', 'Stale'));
    await stalePromise;

    const after = await readServerProfile('u1', 'tok-1', loadU1, now);
    expect(after?.firstName).toBe('Fresh');
    expect(loadU1).toHaveBeenCalledTimes(2);

    // u2 stayed cached
    await readServerProfile('u2', 'tok-2', loadOther, now);
    expect(loadOther).toHaveBeenCalledTimes(1);
  });

  it('evicts oldest entries once SERVER_PROFILE_MAX_ENTRIES is exceeded', async () => {
    const load = jest.fn(async (id: string) => profile(id));
    for (let i = 0; i < SERVER_PROFILE_MAX_ENTRIES + 1; i++) {
      const id = `u-${i}`;
      await readServerProfile(id, `tok-${i}`, () => load(id), now);
    }
    expect(load).toHaveBeenCalledTimes(SERVER_PROFILE_MAX_ENTRIES + 1);
    // Oldest entry (u-0) was evicted -> re-fetches
    await readServerProfile('u-0', 'tok-0', () => load('u-0'), now);
    expect(load).toHaveBeenCalledTimes(SERVER_PROFILE_MAX_ENTRIES + 2);
  });
});
