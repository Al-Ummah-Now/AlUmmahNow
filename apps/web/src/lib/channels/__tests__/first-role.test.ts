import { SessionManager } from '@/lib/auth/session-manager';
import { getChannelRole } from '@/lib/channel-utils';
import { firstPaintRole } from '../first-role';
import { MAX_CACHED_CHANNELS } from '../session-cache';

jest.mock('@/lib/auth/session-manager', () => ({ SessionManager: { getActiveSession: jest.fn() } }));
jest.mock('@/lib/channel-utils', () => ({ getChannelRole: jest.fn() }));

const session = (channels: object[] | null) => jest.mocked(SessionManager.getActiveSession).mockResolvedValue((channels && { availableChannels: channels }) as never);
const others = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `o${i}`, role: 'editor' }));
beforeEach(() => jest.clearAllMocks());

it('is the role in the session, without asking the API', async () => {
  session([...others(2), { id: 'c1', role: 'admin' }]);
  await expect(firstPaintRole('c1')).resolves.toBe('admin');
  session(others(2));
  await expect(firstPaintRole('c1')).resolves.toBeUndefined();
  session(null);
  await expect(firstPaintRole('c1')).resolves.toBeUndefined();
  expect(getChannelRole).not.toHaveBeenCalled();
});

it('asks for the live list when the session may have left the channel out', async () => {
  session(others(MAX_CACHED_CHANNELS));
  jest.mocked(getChannelRole).mockResolvedValueOnce('moderator').mockResolvedValueOnce(null);
  await expect(firstPaintRole('c1')).resolves.toBe('moderator');
  await expect(firstPaintRole('c1')).resolves.toBeUndefined();
});
