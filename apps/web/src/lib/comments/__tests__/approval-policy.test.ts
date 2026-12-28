/** The site-wide comment approval note reads GET /api/comments/policy once a minute; unreadable means no note. */
import { loadCommentApproval, resetCommentApproval } from '../approval-policy';

jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

const answer = (body: unknown, ok = true) =>
  jest.fn().mockResolvedValue({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as typeof fetch;

beforeEach(() => resetCommentApproval());

describe('loadCommentApproval', () => {
  it('reads the switch, once a minute', async () => {
    const on = answer({ success: true, result: { approvalRequired: true } });
    await expect(loadCommentApproval(on, 1_000)).resolves.toBe(true);
    expect(on).toHaveBeenCalledWith('https://api.test/api/comments/policy');
    const off = answer({ success: true, result: { approvalRequired: false } });
    await expect(loadCommentApproval(off, 30_000)).resolves.toBe(true);
    expect(off).not.toHaveBeenCalled();
    await expect(loadCommentApproval(off, 62_000)).resolves.toBe(false);
  });

  it('shows no note when the answer fails or is not usable', async () => {
    await expect(loadCommentApproval(answer({}, false), 1_000)).resolves.toBe(false);
    resetCommentApproval();
    await expect(loadCommentApproval(answer({ result: { approvalRequired: 'yes' } }), 1_000)).resolves.toBe(false);
    resetCommentApproval();
    await expect(loadCommentApproval(jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch, 1_000)).resolves.toBe(false);
  });
});
