/** @jest-environment node */
/** The Shorts button's page: the newest Short, or all Shorts when there is none or the API is slow. */
import { getHomeShorts } from '@/lib/api/shorts';
import NewestShort from '../page';

jest.mock('@/lib/api/shorts', () => ({ getHomeShorts: jest.fn() }));
jest.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`to ${to}`); } }));
const shorts = getHomeShorts as jest.MockedFunction<typeof getHomeShorts>;
const open = (locale: string) => NewestShort({ params: Promise.resolve({ locale }) });

it.each([
  ['the newest one', [{ id: 'a b' }, { id: 'c' }], '/ar/shorts/a%20b'],
  ['all of them when there is none', [], '/ar/shorts'],
  ['all of them when the API failed', null, '/ar/shorts'],
])('opens %s', async (_what, answer, to) => {
  shorts.mockResolvedValue(answer as never);
  await expect(open('ar')).rejects.toThrow(new Error(`to ${to}`));
});

it('opens all of them when the API has not answered in time', async () => {
  jest.useFakeTimers();
  shorts.mockReturnValue(new Promise(() => {}));
  const opened = expect(open('en')).rejects.toThrow(new Error('to /en/shorts'));
  await jest.advanceTimersByTimeAsync(1300);
  await opened;
  jest.useRealTimers();
});
