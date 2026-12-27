/**
 * A post's Share button before and after hydration: the server-rendered button has no click
 * handler, so it is disabled until React hydrates (an early tap used to do nothing and was lost);
 * hydrated, it is enabled and opens the share menu.
 */
import React from 'react';
import { renderToString } from 'react-dom/server';
import { fireEvent, render, screen } from '@testing-library/react';
import type { CommunityPost } from '@al-ummah/shared-types';
import PostEngagement from '../PostEngagement';

const copyText = jest.fn(async (_text: string) => true);
jest.mock('@/lib/share/copy', () => ({ copyText: (text: string) => copyText(text) }));
jest.mock('@/lib/runtime-config', () => ({ ...jest.requireActual('@/lib/runtime-config'), getShortLinkUrl: () => 'https://alummahnow.link' }));
jest.mock('../LikeButton', () => ({ __esModule: true, default: () => null }));
jest.mock('../CommentButton', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/library/SavePostButton', () => ({ SavePostButton: () => null }));

const post = { id: 'p1', channelId: 'c1', userId: 'u1', type: 'text', content: 'Hello', createdAt: '2026-12-15T12:00:00Z', likes: 0, comments: 0, shares: 0, views: 0, pinned: false, status: 'published', visibility: 'public', commentsEnabled: true } as unknown as CommunityPost;

describe('post Share before and after hydration', () => {
  it('is disabled in the server HTML', () => {
    const html = renderToString(<PostEngagement post={post} />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="post-share-button"/);
  });

  it('is enabled once hydrated and opens the share menu', () => {
    render(<PostEngagement post={post} />);
    const share = screen.getByTestId('post-share-button');
    expect(share).toBeEnabled();
    fireEvent.click(share);
    expect(screen.getByTestId('post-share-copy-link')).toBeInTheDocument();
  });

  it.each([
    ['public', 'https://alummahnow.link/p/p1'],
    ['subscribers', `${window.location.origin}/en/post/p1`],
  ])('a %s post copies %s', (visibility, link) => {
    copyText.mockClear();
    render(<PostEngagement post={{ ...post, visibility } as CommunityPost} />);
    fireEvent.click(screen.getByTestId('post-share-button'));
    fireEvent.click(screen.getByTestId('post-share-copy-link'));
    expect(copyText).toHaveBeenCalledWith(link);
  });
});
