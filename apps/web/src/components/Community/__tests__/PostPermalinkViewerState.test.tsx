/** The post's own page opens with what the viewer did with it: their like, and their vote on a poll. */
import React from 'react';
import { render, screen } from '@testing-library/react';
import type { CommunityPost } from '@al-ummah/shared-types';
import PostPermalinkView from '../permalink/PostPermalinkView';

jest.mock('../CommentsSection', () => ({ __esModule: true, default: () => null }));
jest.mock('next/image', () => ({ __esModule: true, default: () => null }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', locale: 'en', isRTL: false, dir: 'ltr' }),
}));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn() }), usePathname: () => '/en/post/p1' }));
jest.mock('@/components/AuthProvider/authContext', () => ({ useOptionalAuth: () => ({ user: { id: 'viewer' } }), useAuth: () => ({ user: { id: 'viewer' } }) }));
jest.mock('@/contexts/ActiveChannelContext', () => ({ useActiveChannel: () => ({ activeChannel: null }) }));
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => ({ user: null }) }));
jest.mock('@/hooks/useProfile', () => ({ useProfile: () => ({ profile: null }) }));
jest.mock('@/services/api/library', () => ({ LibraryService: { getSavedPostIds: jest.fn(async () => []), isPostSaved: jest.fn(async () => false), savePost: jest.fn(), unsavePost: jest.fn() } }));

const poll = {
  id: 'p1', channelId: 'c1', userId: 'u1', type: 'poll', createdAt: '2026-01-01T00:00:00.000Z', likes: 1, comments: 0, shares: 0, views: 0,
  pinned: false, status: 'published', visibility: 'public', commentsEnabled: true,
  poll: { question: 'Which day?', multipleChoice: false, totalVotes: 1, options: [{ id: 'a', text: 'Friday', votes: 1, percentage: 100 }, { id: 'b', text: 'Sunday', votes: 0, percentage: 0 }] },
} as unknown as CommunityPost;

const open = (state: Partial<CommunityPost>) =>
  render(<PostPermalinkView post={{ ...poll, ...state }} locale="en" channelHref="/en/channels/c1" channelName="Noor" />);
it('shows the like and the vote, and takes no second vote', () => {
  open({ viewerHasLiked: true, viewerPollVote: ['a'] });
  expect(screen.getByRole('button', { name: /^Unlike/ })).toHaveAttribute('aria-pressed', 'true');
  const friday = screen.getByRole('button', { name: /^Friday/ });
  expect(friday).toHaveAttribute('aria-pressed', 'true');
  expect(friday).toBeDisabled();
  expect(screen.getByRole('button', { name: /^Sunday/ })).toHaveAttribute('aria-pressed', 'false');
});

it('shows neither to a viewer who did neither', () => {
  open({ viewerHasLiked: false });
  expect(screen.getByRole('button', { name: /^Like/ })).toHaveAttribute('aria-pressed', 'false');
  const friday = screen.getByRole('button', { name: /^Friday/ });
  expect(friday).toHaveAttribute('aria-pressed', 'false');
  expect(friday).toBeEnabled();
});
