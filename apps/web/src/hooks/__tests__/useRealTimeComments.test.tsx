import { act, renderHook } from '@testing-library/react';
import { useRealTimeComments } from '@/hooks/useRealTimeComments';
import type { Comments } from '@/interfaces';

let subscribedHandler: ((data: unknown) => void) | null = null;
let viewerHandler: ((data: unknown) => void) | null = null;

jest.mock('@/lib/websocket/WebSocketProvider', () => ({
  useWebSocketSubscription: (channel: string, handler: (data: unknown) => void) => {
    if (channel.startsWith('user:')) viewerHandler = handler;
    else if (channel) subscribedHandler = handler;
    return true;
  },
}));

jest.mock('@/hooks/useHumanCheck', () => ({
  useHumanCheck: () => ({ ensureHuman: jest.fn(async () => ({ ok: true })), checking: false }),
}));

const mockListComments = jest.fn();
const mockCreate = jest.fn();
const mockApprove = jest.fn();
jest.mock('@/lib/api/video-comments', () => ({
  listComments: (...args: unknown[]) => mockListComments(...args),
  listReplies: jest.fn(),
  createComment: (...args: unknown[]) => mockCreate(...args),
  approveComment: (...args: unknown[]) => mockApprove(...args),
}));
const mockUpdate = jest.fn();
const mockDelete = jest.fn();
jest.mock('@/lib/api/videos', () => ({
  updateVideoComment: (...args: unknown[]) => mockUpdate(...args),
  deleteVideoComment: (...args: unknown[]) => mockDelete(...args),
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
    let resolvePage!: (page: { comments: Comments[]; publicTotal: number; nextCursor: string | null; commentSettings: 'on' }) => void;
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
      resolvePage({ comments: [], publicTotal: 0, nextCursor: null, commentSettings: 'on' });
    });

    expect(result.current.comments.map((c) => c.id)).toEqual(['c-live']);
    expect(result.current.commentsCount).toBe(1);
  });

  it('does not duplicate a live comment_added event already included in listComments', async () => {
    let resolvePage!: (page: { comments: Comments[]; publicTotal: number; nextCursor: string | null; commentSettings: 'on' }) => void;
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
      resolvePage({ comments: [liveComment], publicTotal: 1, nextCursor: null, commentSettings: 'on' });
    });

    expect(result.current.comments.map((c) => c.id)).toEqual(['c-dup']);
    expect(result.current.commentsCount).toBe(1);
  });

  it('applies a comment_deleted event that arrives while initial listComments is in flight', async () => {
    let resolvePage!: (page: { comments: Comments[]; publicTotal: number; nextCursor: string | null; commentSettings: 'on' }) => void;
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
      resolvePage({ comments: [existing], publicTotal: 1, nextCursor: null, commentSettings: 'on' });
    });

    expect(result.current.comments).toEqual([]);
    expect(result.current.commentsCount).toBe(0);
  });

  it('does not double-count repliesCount when replaying a reply already counted in listComments', async () => {
    let resolvePage!: (page: { comments: Comments[]; publicTotal: number; nextCursor: string | null; commentSettings: 'on' }) => void;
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
      resolvePage({ comments: [parent], publicTotal: 1, nextCursor: null, commentSettings: 'on' });
    });

    expect(result.current.comments[0].repliesCount).toBe(1);
    expect(result.current.replies['p-1'].items.map((r) => r.id)).toEqual(['r-live']);
  });

  it('raises repliesCount when replaying a reply onto a stale listComments snapshot with repliesCount 0', async () => {
    let resolvePage!: (page: { comments: Comments[]; publicTotal: number; nextCursor: string | null; commentSettings: 'on' }) => void;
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
      resolvePage({ comments: [parent], publicTotal: 1, nextCursor: null, commentSettings: 'on' });
    });

    expect(result.current.comments[0].repliesCount).toBe(1);
    expect(result.current.replies['p-1'].items.map((r) => r.id)).toEqual(['r-stale']);
  });
});

describe('useRealTimeComments: comments that wait for approval', () => {
  const page = (comments: Comments[], publicTotal: number) => ({ comments, publicTotal, nextCursor: null, commentSettings: 'held' as const });
  const held = (id: string) => ({ ...makeComment(id, 'Waits'), isHeld: true });
  const open = async (comments: Comments[], publicTotal: number) => {
    mockListComments.mockResolvedValue(page(comments, publicTotal));
    const hook = renderHook(() => useRealTimeComments({ videoId: 'vid-1', channelId: '', viewerId: 'user-1' }));
    await act(async () => {});
    return hook.result;
  };
  const live = (type: string, id: string, comment?: Comments, parentCommentId: string | null = null) =>
    act(() => subscribedHandler!({ type, videoId: 'vid-1', commentId: id, parentCommentId, comment }));

  beforeEach(() => {
    [mockListComments, mockCreate, mockApprove, mockUpdate, mockDelete].forEach((m) => m.mockReset());
    mockDelete.mockResolvedValue({ success: true });
  });

  it('the heading keeps the public count while the writer posts, sees and removes a waiting comment', async () => {
    const result = await open([held('mine'), makeComment('a', 'Public')], 1);
    expect(result.current.comments).toHaveLength(2);
    expect(result.current.commentsCount).toBe(1);
    mockCreate.mockResolvedValue({ ok: true, comment: held('new') });
    await act(async () => { expect(await result.current.addComment('Waits')).toEqual({ ok: true, held: true }); });
    expect(result.current.comments).toHaveLength(3);
    expect(result.current.commentsCount).toBe(1);
    await act(async () => { await result.current.deleteComment('new'); });
    expect(result.current.commentsCount).toBe(1);
    await act(async () => { await result.current.deleteComment('a'); });
    expect(result.current.commentsCount).toBe(0);
  });

  it('counts a comment once when it is approved, heard live or approved here', async () => {
    const result = await open([held('mine')], 0);
    live('comment_added', 'mine', makeComment('mine', 'Waits'));
    live('comment_added', 'mine', makeComment('mine', 'Waits'));
    expect(result.current.commentsCount).toBe(1);
    expect(result.current.comments[0].isHeld).toBe(false);

    const owner = await open([held('b')], 4);
    mockApprove.mockResolvedValue({ ok: true });
    await act(async () => { await owner.current.approveComment('b'); });
    live('comment_added', 'b', makeComment('b', 'Waits'));
    expect(owner.current.commentsCount).toBe(5);
    expect(owner.current.comments[0].isHeld).toBe(false);
  });

  it('a new text shows as waiting to its writer until the approved one arrives', async () => {
    const result = await open([makeComment('a', 'Approved')], 1);
    mockUpdate.mockResolvedValue({ success: true, result: { comment: { id: 'a', text: 'New', isEdited: false, isEditHeld: true } } });
    await act(async () => { await result.current.updateComment('a', 'New'); });
    expect(result.current.comments[0]).toMatchObject({ text: 'New', isEditHeld: true, isEdited: false });
    live('comment_updated', 'a', { id: 'a', text: 'New', isEdited: true } as Comments);
    expect(result.current.comments[0]).toMatchObject({ text: 'New', isEditHeld: false, isEdited: true });
    expect(result.current.commentsCount).toBe(1);
  });

  it('the current text comes back to its writer when the channel keeps it, on this video only', async () => {
    const result = await open([{ ...makeComment('a', 'New'), isEditHeld: true }], 1);
    const kept = (over: object) => act(() => viewerHandler!({ type: 'comment_reviewed', kind: 'video', targetId: 'vid-1', commentId: 'a', parentCommentId: null, comment: { id: 'a', text: 'Approved', isEdited: false }, ...over }));
    kept({ targetId: 'vid-2' });
    kept({ kind: 'post' });
    kept({ type: 'notification' });
    expect(result.current.comments[0]).toMatchObject({ text: 'New', isEditHeld: true });
    kept({});
    expect(result.current.comments[0]).toMatchObject({ text: 'Approved', isEditHeld: false, isEdited: false, author: { displayName: 'Author' } });
  });

  it('approves the text that was read; one changed since stays waiting with its new text', async () => {
    const owner = await open([{ ...held('b'), textVersion: 'v1' }], 0);
    mockApprove.mockResolvedValueOnce({ ok: false, current: { text: 'Swapped', textVersion: 'v2' } });
    await act(async () => { expect(await owner.current.approveComment('b')).toBe('changed'); });
    expect(mockApprove).toHaveBeenLastCalledWith('vid-1', 'b', 'v1');
    expect(owner.current.comments[0]).toMatchObject({ text: 'Swapped', isHeld: true });
    expect(owner.current.commentsCount).toBe(0);
    mockApprove.mockResolvedValueOnce({ ok: false });
    await act(async () => { expect(await owner.current.approveComment('b')).toBe('failed'); });
    mockApprove.mockResolvedValueOnce({ ok: true });
    await act(async () => { expect(await owner.current.approveComment('b')).toBe('approved'); });
    expect(mockApprove).toHaveBeenLastCalledWith('vid-1', 'b', 'v2');
    expect(owner.current.comments[0]).toMatchObject({ text: 'Swapped', isHeld: false });
  });
});
