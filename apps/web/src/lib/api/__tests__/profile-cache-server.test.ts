/** @jest-environment node */
/**
 * On the server the module is shared by every request (and user) in the isolate: it must never
 * hold a profile there.
 */
import type { Profile } from '@/interfaces';
import { peekProfile, primeProfile, readProfileShared } from '../profile-cache';

it('calls the loader every time and keeps nothing on the server', async () => {
  const load = jest.fn(async (id: string): Promise<Profile> => ({ id, email: `${id}@test.local`, firstName: 'A', lastName: '' }));
  await readProfileShared('u1', load);
  await readProfileShared('u1', load);
  expect(load).toHaveBeenCalledTimes(2);
  primeProfile({ id: 'u1', email: 'u1@test.local', firstName: 'B', lastName: '' });
  expect(peekProfile('u1')).toBeUndefined();
});
