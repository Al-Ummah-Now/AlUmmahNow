/** @jest-environment jsdom */
const error = jest.fn();
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: (...a: unknown[]) => error(...a) } }));
const readProfileShared = jest.fn();
jest.mock('@/lib/api/profile-cache', () => ({ ...jest.requireActual('@/lib/api/profile-cache'), readProfileShared: (...a: unknown[]) => readProfileShared(...a) }));

import { checkProfileExists } from '@/lib/api/profiles-client';

it('a failed profile check is reported once, with its error, and counts as "exists"', async () => {
  const lost = new TypeError('Failed to fetch');
  readProfileShared.mockRejectedValue(lost);
  await expect(checkProfileExists({ id: 'usr_1' } as never)).resolves.toBe(true);
  // Without the error, a lost connection was recorded as an unknown failure
  expect(error.mock.calls).toEqual([['[checkProfileExists] Profile check failed', lost]]);
});
