/**
 * The comment count shows once there is a comment: a lone zero reads as a dot in Arabic («٠»),
 * so a post with none shows the icon and its label only.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import CommentButton from '../CommentButton';

describe('CommentButton count', () => {
  it.each([false, true])('shows no count without comments (isRTL %s)', (isRTL) => {
    render(<CommentButton postId="p1" commentCount={0} isRTL={isRTL} />);
    const button = screen.getByRole('button');
    expect(button.textContent).not.toMatch(/[0٠]/);
  });

  it('shows the count in the page language once there are comments', () => {
    render(<CommentButton postId="p1" commentCount={3} isRTL />);
    expect(screen.getByRole('button')).toHaveTextContent('٣');
  });
});
