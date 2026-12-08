/**
 * #303 / #277: one profile read per user in the browser, shared by every caller; nothing kept that
 * could be stale after a change, and nothing shared between users.
 */
import type { Profile } from '@/interfaces';
import {
  PROFILE_FRESH_MS,
  invalidateProfile,
  peekProfile,
  primeProfile,
  readProfileShared,
  subscribeProfile,
} from '../profile-cache';

const profile = (id: string, firstName = 'Amina'): Profile => ({ id, email: `${id}@test.local`, firstName, lastName: '' });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let clock = 1_000;
const now = () => clock;

beforeEach(() => {
  invalidateProfile();
  clock = 1_000;
});

describe('readProfileShared', () => {
  it('six callers while a read is in flight make one read and all get its answer', async () => {
    const pending = deferred<Profile | null>();
    const load = jest.fn(() => pending.promise);
    const reads = Array.from({ length: 6 }, () => readProfileShared('u1', load, now));
    expect(load).toHaveBeenCalledTimes(1);
    pending.resolve(profile('u1'));
    const answers = await Promise.all(reads);
    expect(answers.every((p) => p?.id === 'u1')).toBe(true);
  });

  it('reuses a loaded profile while fresh, then reads again', async () => {
    const load = jest.fn(async (id: string) => profile(id));
    await readProfileShared('u1', load, now);
    clock += PROFILE_FRESH_MS - 1;
    await readProfileShared('u1', load, now);
    expect(load).toHaveBeenCalledTimes(1);
    clock += 1;
    await readProfileShared('u1', load, now);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never shares one user\'s profile with another', async () => {
    const load = jest.fn(async (id: string) => profile(id, id === 'u1' ? 'Amina' : 'Omar'));
    const [a, b] = await Promise.all([readProfileShared('u1', load, now), readProfileShared('u2', load, now)]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(a?.firstName).toBe('Amina');
    expect(b?.firstName).toBe('Omar');
    expect(peekProfile('u2', now)?.firstName).toBe('Omar');
  });

  it('does not keep "no profile": a profile created a moment later is seen at once', async () => {
    const load = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(profile('u1'));
    expect(await readProfileShared('u1', load, now)).toBeNull();
    expect((await readProfileShared('u1', load, now))?.id).toBe('u1');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed read', async () => {
    const load = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(profile('u1'));
    await expect(readProfileShared('u1', load, now)).rejects.toThrow('offline');
    expect((await readProfileShared('u1', load, now))?.id).toBe('u1');
  });
});

describe('changes invalidate at once', () => {
  it('a saved profile replaces the copy without a read, and listeners hear it', async () => {
    const load = jest.fn(async (id: string) => profile(id, 'Old'));
    await readProfileShared('u1', load, now);
    const heard = jest.fn();
    const stop = subscribeProfile(heard);
    primeProfile(profile('u1', 'New'), now);
    expect((await readProfileShared('u1', load, now))?.firstName).toBe('New');
    expect(load).toHaveBeenCalledTimes(1);
    expect(heard).toHaveBeenCalledWith('u1', expect.objectContaining({ firstName: 'New' }));
    stop();
    primeProfile(profile('u1', 'Newer'), now);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('sign-out / account switch forgets every profile', async () => {
    const load = jest.fn(async (id: string) => profile(id));
    await readProfileShared('u1', load, now);
    await readProfileShared('u2', load, now);
    invalidateProfile();
    expect(peekProfile('u1', now)).toBeUndefined();
    await readProfileShared('u1', load, now);
    await readProfileShared('u2', load, now);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('forgetting one user keeps the others', async () => {
    const load = jest.fn(async (id: string) => profile(id));
    await readProfileShared('u1', load, now);
    await readProfileShared('u2', load, now);
    invalidateProfile('u1');
    expect(peekProfile('u1', now)).toBeUndefined();
    expect(peekProfile('u2', now)).toBeDefined();
  });

  it('a read that was in flight when the session changed is not kept', async () => {
    const pending = deferred<Profile | null>();
    const load = jest.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(profile('u1', 'Fresh'));
    const stale = readProfileShared('u1', load, now);
    invalidateProfile();
    pending.resolve(profile('u1', 'Stale'));
    await stale;
    expect(peekProfile('u1', now)).toBeUndefined();
    expect((await readProfileShared('u1', load, now))?.firstName).toBe('Fresh');
  });

  it('a save during an in-flight read wins over that read', async () => {
    const pending = deferred<Profile | null>();
    readProfileShared('u1', () => pending.promise, now);
    primeProfile(profile('u1', 'Saved'), now);
    pending.resolve(profile('u1', 'Old'));
    await pending.promise;
    expect(peekProfile('u1', now)?.firstName).toBe('Saved');
  });
});
