/**
 * The website's rule for a post comment's menu: the viewer's own comment (written by them, or by a channel they
 * manage) never offers Report or Block; someone else's does.
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { PostComment } from '@al-ummah/shared-types';
import Comment from '../Comment';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));
jest.mock('@/hooks/useMultiAccount', () => ({
  useOptionalMultiAccount: () => ({ user: { id: 'u-salma', channels: [{ id: 'ch-noor' }] } }),
}));
jest.mock('@/lib/api/post-comments', () => ({ listCommentReplies: jest.fn().mockResolvedValue({ success: true, comments: [] }) }));
jest.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => ({ confirm: jest.fn(), confirmDialog: null }) }));
jest.mock('@/components/moderation/ReportContentButton', () => ({ __esModule: true, default: () => null }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock('next/image', () => ({
  __esModule: true,
  // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
  default: ({ fill: _fill, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { fill?: boolean }) => <img {...props} />,
}));

const comment = (over: Partial<PostComment> = {}): PostComment => ({
  id: 'c1', postId: 'p1', channelId: null, userId: 'u-yusuf', content: 'Salam', userDisplayName: 'Yusuf Rahman', userAvatarUrl: 'https://img.test/a.jpg',
  channelVerified: false, likes: 0, repliesCount: 0, isPinned: false, isEdited: false, isHeartedByCreator: false, createdAt: new Date().toISOString(),
  ...over,
} as PostComment);

const openMenu = (c: PostComment) => {
  render(<Comment comment={c} postChannelId="ch-huda" postId="p1" userId="u-salma" />);
  fireEvent.click(screen.getByTestId('comment-actions'));
};

describe('post comment menu on own content', () => {
  it('own comment: Edit and Delete, no Report or Block', () => {
    openMenu(comment({ userId: 'u-salma', userDisplayName: 'Salma Haddad' }));
    expect(screen.getByTestId('comment-edit')).toBeInTheDocument();
    expect(screen.getByTestId('comment-delete')).toBeInTheDocument();
    expect(screen.queryByTestId('comment-report')).toBeNull();
    expect(screen.queryByTestId('comment-block')).toBeNull();
  });

  it("someone else's comment: Report and Block", () => {
    openMenu(comment());
    expect(screen.getByTestId('comment-report')).toBeInTheDocument();
    expect(screen.getByTestId('comment-block')).toBeInTheDocument();
    expect(screen.queryByTestId('comment-edit')).toBeNull();
  });

  it('written by a channel the viewer manages: their own, so no Report or Block', () => {
    openMenu(comment({ channelId: 'ch-noor', userDisplayName: 'Noor Channel' }));
    expect(screen.queryByTestId('comment-report')).toBeNull();
    expect(screen.queryByTestId('comment-block')).toBeNull();
  });
});
