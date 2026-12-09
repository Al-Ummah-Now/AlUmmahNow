import { act, renderHook } from '@testing-library/react';
import { useRealTimeComments } from '@/hooks/useRealTimeComments';
import type { Comments } from '@/interfaces';

let subscribedHandler: ((data: unknown) => void) | null = null;

jest.mock('@/lib/websocket/WebSocketProvider', () => ({
  useWebSocketSubscription: (_channel: string, handler: (data: unknown) => void) => {
    subscribedHandler = handler;
    return true;
  },
}));

jest.mock('@/hooks/useHumanCheck', () => ({
  useHumanCheck: () => ({ ensureHuman: jest.fn(async () => 'ok'), checking: false }),
}));

const mockListComments = jest.fn();
jest.mock('@/lib/api/video-comments', () => ({
  listComments: (...args: unknown[]) => mockListComments(...args),
  listReplies: jest.fn(),
  createComment: jest.fn(),
  approveComment: jest.fn(),
}));

function makeComment(id: string, text: string): Comments {
  return {
    id,
    videoId: 'vid-1',
    userId: 'user-1',
    channelId: 'ch-1',
    text,
    dateCreated: '2026-12-09T00:00:00.000Z',
    dateModified: '2026-12-09T00:00:00.000Z',
    likesCount: 0,
    dislikesCount: 0,
    repliesCount: 0,
    isLiked: false,
    isDisliked: false,
    isPinned: false,
    isEdited: false,
    isDeleted: false,
    author: { userId: 'user-1', channelId: 'ch-1', displayName: 'Author' },
  };
}

describe('useRealTimeComments — initial load vs realtime race (#1021)', () => {
  beforeEach(() => {
    subscribedHandler = null;
    mockListComments.mockReset();
  });

  it('preserves a live comment_added event that arrives while initial listComments is in flight', async () => {
    let resolvePage!: (page: { comments: Comments[]; total: number; nextCursor: string | null; commentSettings: 'on' }) => void;
    mockListComments.mockReturnValue(new Promise((resolve) => { resolvePage = resolve; }));

    const { result } = renderHook(() => useRealTimeComments({ videoId: 'vid-1', channelId: '' }));
    expect(subscribedHandler).not.toBeNull();

    const liveComment = makeComment('c-live', 'release live comment');
    act(() => {
      subscribedHandler!({
        type: 'comment_added',
        videoId: 'vid-1',
        commentId: 'c-live',
        parentCommentId: null,
        comment: liveComment,
      });
    });
    expect(result.current.comments.map((c) => c.id)).toEqual(['c-live']);

    // Stale initial fetch resolves with empty comments: must NOT wipe out c-live
    await act(async () => {
      resolvePage({ comments: [], total: 0, nextCursor: null, commentSettings: 'on' });
    });

    expect(result.current.comments.map((c) => c.id)).toEqual(['c-live']);
    expect(result.current.commentsCount).toBe(1);
  });

  it('does not duplicate a live comment_added event already included in listComments', async () => {
    let resolvePage!: (page: { comments: Comments[]; total: number; nextCursor: string | null; commentSettings: 'on' }) => void;
    mockListComments.mockReturnValue(new Promise((resolve) => { resolvePage = resolve; }));

    const { result } = renderHook(() => useRealTimeComments({ videoId: 'vid-1', channelId: '' }));
    const liveComment = makeComment('c-dup', 'already in snapshot');

    act(() => {
      subscribedHandler!({
        type: 'comment_added',
        videoId: 'vid-1',
        commentId: 'c-dup',
        parentCommentId: null,
        comment: liveComment,
      });
    });

    await act(async () => {
      resolvePage({ comments: [liveComment], total: 1, nextCursor: null, commentSettings: 'on' });
    });

    expect(result.current.comments.map((c) => c.id)).toEqual(['c-dup']);
    expect(result.current.commentsCount).toBe(1);
  });

  it('applies a comment_deleted event that arrives while initial listComments is in flight', async () => {
    let resolvePage!: (page: { comments: Comments[]; total: number; nextCursor: string | null; commentSettings: 'on' }) => void;
    mockListComments.mockReturnValue(new Promise((resolve) => { resolvePage = resolve; }));

    const { result } = renderHook(() => useRealTimeComments({ videoId: 'vid-1', channelId: '' }));
    const existing = makeComment('c-old', 'soon deleted');

    act(() => {
      subscribedHandler!({
        type: 'comment_deleted',
        videoId: 'vid-1',
        commentId: 'c-old',
        parentCommentId: null,
      });
    });

    await act(async () => {
      resolvePage({ comments: [existing], total: 1, nextCursor: null, commentSettings: 'on' });
    });

    expect(result.current.comments).toEqual([]);
    expect(result.current.commentsCount).toBe(0);
  });

  it('does not double-count repliesCount when replaying a reply already counted in listComments', async () => {
    let resolvePage!: (page: { comments: Comments[]; total: number; nextCursor: string | null; commentSettings: 'on' }) => void;
    mockListComments.mockReturnValue(new Promise((resolve) => { resolvePage = resolve; }));

    const { result } = renderHook(() => useRealTimeComments({ videoId: 'vid-1', channelId: '' }));
    const reply = makeComment('r-live', 'live reply');

    act(() => {
      subscribedHandler!({
        type: 'comment_added',
        videoId: 'vid-1',
        commentId: 'r-live',
        parentCommentId: 'p-1',
        comment: reply,
      });
    });

    // Snapshot already includes r-live in parent's repliesCount
    const parent = { ...makeComment('p-1', 'parent'), repliesCount: 1 };
    await act(async () => {
      resolvePage({ comments: [parent], total: 1, nextCursor: null, commentSettings: 'on' });
    });

    expect(result.current.comments[0].repliesCount).toBe(1);
    expect(result.current.replies['p-1'].items.map((r) => r.id)).toEqual(['r-live']);
  });

  it('raises repliesCount when replaying a reply onto a stale listComments snapshot with repliesCount 0', async () => {
    let resolvePage!: (page: { comments: Comments[]; total: number; nextCursor: string | null; commentSettings: 'on' }) => void;
    mockListComments.mockReturnValue(new Promise((resolve) => { resolvePage = resolve; }));

    const { result } = renderHook(() => useRealTimeComments({ videoId: 'vid-1', channelId: '' }));
    const reply = makeComment('r-stale', 'live reply before snapshot');

    act(() => {
      subscribedHandler!({
        type: 'comment_added',
        videoId: 'vid-1',
        commentId: 'r-stale',
        parentCommentId: 'p-1',
        comment: reply,
      });
    });

    // Stale snapshot has repliesCount: 0
    const parent = { ...makeComment('p-1', 'parent'), repliesCount: 0 };
    await act(async () => {
      resolvePage({ comments: [parent], total: 1, nextCursor: null, commentSettings: 'on' });
    });

    expect(result.current.comments[0].repliesCount).toBe(1);
    expect(result.current.replies['p-1'].items.map((r) => r.id)).toEqual(['r-stale']);
  });
});
