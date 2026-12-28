/**
 * A comment or reply that waits for the channel's approval on a community post: its writer sees it with the
 * same "Held for review" state as on videos, and the post's public count does not move.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PostComment } from '@al-ummah/shared-types';
import CommentsSection from '../CommentsSection';
import { createPostComment, deletePostComment, listCommentReplies, listPostComments, updatePostComment } from '@/lib/api/post-comments';

let approval = true;
let lang: 'en' | 'ar' = 'en';
jest.mock('@/lib/comments/approval-policy', () => ({ useCommentApproval: () => approval }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: lang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang,
    isRTL: lang === 'ar',
  }),
}));
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => ({ user: null }) }));
jest.mock('@/hooks/useHumanCheck', () => ({ useHumanCheck: () => ({ ensureHuman: async () => ({ ok: true }), checking: false }) }));
jest.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => ({ confirm: async () => true, dialog: null }) }));
jest.mock('@/lib/api/post-comments', () => ({ listPostComments: jest.fn(), createPostComment: jest.fn(), listCommentReplies: jest.fn(), deletePostComment: jest.fn(), updatePostComment: jest.fn() }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

const comment = (id: string, over: Partial<PostComment> = {}): PostComment => ({
  id, postId: 'p1', channelId: 'c2', userId: 'u9', content: `Text ${id}`, userDisplayName: 'Sara', channelVerified: false, likes: 0,
  repliesCount: 0, isPinned: false, isEdited: false, isHeartedByCreator: false, createdAt: new Date().toISOString(), ...over,
} as PostComment);
const show = (userId = 'u2') =>
  render(<CommentsSection postChannelId="c1" postId="p1" postOwnerId="u1" commentsCount={1} commentsEnabled isRTL={lang === 'ar'} userId={userId} userDisplayName="Hana Malik" />);
const heading = () => screen.getByRole('heading', { level: 3 });

beforeEach(() => {
  approval = true;
  lang = 'en';
  jest.clearAllMocks();
  (listPostComments as jest.Mock).mockResolvedValue({ success: true, comments: [comment('a')], pagination: { hasNext: false } });
  (deletePostComment as jest.Mock).mockResolvedValue({ success: true });
});

describe('post comments that wait for approval', () => {
  it('says so to viewers above the box, in both languages; not to the channel owner, and not with the switch off', async () => {
    const { unmount } = show();
    expect(await screen.findByTestId('post-comments-held-info')).toHaveTextContent('Comments on this post are reviewed by the creator before they appear.');
    unmount();
    lang = 'ar';
    const arabic = show();
    expect(screen.getByTestId('post-comments-held-info')).toHaveTextContent('هذا المنشور');
    arabic.unmount();
    lang = 'en';
    const owner = show('u1');
    expect(screen.queryByTestId('post-comments-held-info')).toBeNull();
    owner.unmount();
    approval = false;
    show();
    expect(screen.queryByTestId('post-comments-held-info')).toBeNull();
    await screen.findByText('Text a');
  });

  it('a waiting comment shows its state with no like or reply, and the count stays; deleting it leaves the count too', async () => {
    (createPostComment as jest.Mock).mockResolvedValue({ success: true, comment: comment('mine', { userId: 'u2', isHeld: true }) });
    show();
    await screen.findByText('Text a');
    fireEvent.change(screen.getByTestId('post-comment-input'), { target: { value: 'Salam' } });
    fireEvent.submit(screen.getByTestId('post-comment-input').closest('form')!);
    expect(await screen.findByTestId('post-comment-held')).toHaveTextContent('Held for review');
    expect(screen.getByTestId('post-comment-held-notice')).toHaveTextContent('Your comment will appear once the creator approves it.');
    expect(heading()).toHaveTextContent('1 comment');
    // Only the published comment has the action row
    expect(screen.getAllByRole('button', { name: 'Like' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Reply' })).toHaveLength(1);

    fireEvent.keyDown(screen.getAllByTestId('comment-actions')[0]!, { key: 'Enter' });
    fireEvent.click(screen.queryByTestId('comment-delete') ?? (fireEvent.click(screen.getAllByTestId('comment-actions')[0]!), await screen.findByTestId('comment-delete')));
    await waitFor(() => expect(screen.queryByText('Text mine')).toBeNull());
    expect(heading()).toHaveTextContent('1 comment');
  });

  it('a changed text that waits says so to its writer, in both languages', async () => {
    for (const [locale, badge, notice] of [['en', 'Edit held for review', 'Only you see your new text'], ['ar', 'التعديل بانتظار المراجعة', 'لا يرى نصك الجديد غيرك']] as const) {
      lang = locale;
      (listPostComments as jest.Mock).mockResolvedValue({ success: true, comments: [comment('a', { userId: 'u2' })], pagination: { hasNext: false } });
      (updatePostComment as jest.Mock).mockResolvedValue({ success: true, comment: comment('a', { userId: 'u2', content: 'New words', isEditHeld: true }) });
      const { unmount } = show();
      await screen.findByText('Text a');
      expect(screen.queryByTestId('post-comment-edit-held')).toBeNull();
      fireEvent.click(screen.getByTestId('comment-actions'));
      fireEvent.click(await screen.findByTestId('comment-edit'));
      fireEvent.change(screen.getByDisplayValue('Text a'), { target: { value: 'New words' } });
      fireEvent.click(screen.getByRole('button', { name: locale === 'ar' ? 'حفظ' : 'Save' }));
      expect(await screen.findByTestId('post-comment-edit-held')).toHaveTextContent(badge);
      expect(screen.getByText('New words')).toBeInTheDocument();
      expect(screen.getByTestId('post-comment-edit-held-notice')).toHaveTextContent(notice);
      expect(screen.queryByTestId('post-comment-held')).toBeNull();
      unmount();
    }
  });

  it('a published comment still counts at once', async () => {
    (createPostComment as jest.Mock).mockResolvedValue({ success: true, comment: comment('b', { userId: 'u2' }) });
    show();
    await screen.findByText('Text a');
    fireEvent.change(screen.getByTestId('post-comment-input'), { target: { value: 'Salam' } });
    fireEvent.submit(screen.getByTestId('post-comment-input').closest('form')!);
    await screen.findByText('Text b');
    expect(heading()).toHaveTextContent('2 comments');
    expect(screen.queryByTestId('post-comment-held-notice')).toBeNull();
  });

  it('a waiting reply shows its state in the thread and leaves the count', async () => {
    (createPostComment as jest.Mock).mockResolvedValue({ success: true, comment: comment('r1', { userId: 'u2', parentCommentId: 'a', isHeld: true }) });
    (listCommentReplies as jest.Mock).mockResolvedValue({ success: true, comments: [], pagination: { hasNext: false } });
    show();
    await screen.findByText('Text a');
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    const form = screen.getByPlaceholderText('Write your reply...').closest('form')!;
    fireEvent.change(within(form).getByRole('textbox'), { target: { value: 'Salam' } });
    fireEvent.submit(form);
    expect(await screen.findByText('Text r1')).toBeInTheDocument();
    expect(screen.getByTestId('post-comment-held')).toBeInTheDocument();
    expect(screen.getByTestId('post-reply-held-notice')).toBeInTheDocument();
    expect(heading()).toHaveTextContent('1 comment');
  });
});
