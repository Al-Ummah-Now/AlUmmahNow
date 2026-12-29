/** The Studio post list says that a post, or an edit of it, is being checked, in the words of the video list. */
import React from 'react';
import { render, screen } from '@testing-library/react';
import type { CommunityPost } from '@al-ummah/shared-types';

let lang: 'en' | 'ar' = 'en';
jest.mock('next/image', () => ({ __esModule: true, default: () => null }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: lang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang, locale: lang, isRTL: lang === 'ar', dir: lang === 'ar' ? 'rtl' : 'ltr',
  }),
}));

import { PostCard } from '../PostCard';

const SINCE = '2026-12-29T10:00:00.000Z';
const post = (over: object) => ({
  id: 'p1', channelId: 'c1', userId: 'u1', type: 'cards', content: 'Cards', createdAt: SINCE, likes: 0, comments: 0, shares: 0, views: 0, pinned: false,
  status: 'published', visibility: 'public', commentsEnabled: true, channelName: 'Channel', channelVerified: false, ...over,
}) as unknown as CommunityPost;
const line = (over: object) => {
  const { unmount } = render(<PostCard post={post(over)} locale={lang} onView={jest.fn()} onDelete={jest.fn(async () => undefined)} />);
  const text = screen.queryByTestId('studio-video-review')?.textContent ?? null;
  unmount();
  return text;
};
const approved = { review: { status: 'approved', since: SINCE } };

it.each([
  ['en', /^In review/, 'A reviewer will check it', /^Not approved: hate speech/],
  ['ar', /^قيد المراجعة/, 'سيراجعه أحد المراجعين', /^لم تتم الموافقة: خطاب كراهية/],
] as const)('in %s', (language, checking, held, rejected) => {
  lang = language;
  expect(line({ ...approved, editReview: { status: 'checking', since: SINCE } })).toMatch(checking);
  expect(line({ ...approved, editReview: { status: 'in_review', since: SINCE } })).toBe(held);
  expect(line({ review: { status: 'checking', since: SINCE } })).toMatch(checking);
  expect(line({ review: { status: 'rejected', since: SINCE, reasonCode: 'hate' } })).toMatch(rejected);
  expect(line(approved)).toBeNull();
  expect(line({})).toBeNull();
});

it('a post held for its check is not called published; one whose edit waits is', () => {
  lang = 'en';
  const published = (over: object) => {
    const { unmount } = render(<PostCard post={post(over)} locale="en" onView={jest.fn()} onDelete={jest.fn(async () => undefined)} />);
    const found = !!screen.queryByText('Published');
    unmount();
    return found;
  };
  expect(['checking', 'in_review', 'rejected'].map((status) => published({ review: { status, since: SINCE } }))).toEqual([false, false, false]);
  expect([published(approved), published({}), published({ ...approved, editReview: { status: 'checking', since: SINCE } })]).toEqual([true, true, true]);
});
