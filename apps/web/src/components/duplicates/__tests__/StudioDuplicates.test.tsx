import { render, waitFor } from '@testing-library/react';
import { StudioDuplicates } from '../StudioDuplicates';

let search = '';
const request = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(search),
}));
jest.mock('../client', () => ({
  DuplicateApiError: class DuplicateApiError extends Error { code = ''; },
  duplicateJobActive: () => false,
  duplicateRequest: (...args: unknown[]) => request(...args),
  useDuplicateJob: () => undefined,
}));

const EMPTY = { items: [], nextCursor: null, lastScannedAt: null, canBulkRemove: false, activeJobs: [] };

describe('StudioDuplicates', () => {
  beforeEach(() => {
    request.mockReset();
    request.mockImplementation((_locale: string, path: string) => Promise.resolve(path.startsWith('/groups/') ? { id: 'g1', members: [] } : EMPTY));
  });

  it('opens the comparison of the group Studio Videos linked to (?group=)', async () => {
    search = 'group=g1';
    render(<StudioDuplicates locale="en" channelId="c1" />);
    await waitFor(() => expect(request).toHaveBeenCalledWith('en', '/groups/g1'));
    expect(request.mock.calls.filter(([, path]) => path === '/groups/g1')).toHaveLength(1);
  });

  it('opens no comparison without a link', async () => {
    search = '';
    render(<StudioDuplicates locale="en" channelId="c1" />);
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(request.mock.calls.some(([, path]) => String(path).startsWith('/groups/'))).toBe(false);
  });
});
