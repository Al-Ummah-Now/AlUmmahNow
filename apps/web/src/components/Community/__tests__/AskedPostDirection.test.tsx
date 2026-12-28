/** English polls and quizzes on an Arabic page: each text keeps its own direction, so its marks stay where they were typed. */
import React from 'react';
import { render, screen } from '@testing-library/react';
import type { CommunityPost } from '@al-ummah/shared-types';
import PollPost from '../types/PollPost';
import QuizPost from '../types/QuizPost';

jest.mock('next/image', () => ({ __esModule: true, default: () => null }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS, lang: 'ar', locale: 'ar', isRTL: true, dir: 'rtl' }),
}));
jest.mock('@/components/AuthProvider/authContext', () => ({ useOptionalAuth: () => ({ user: null }), useAuth: () => ({ user: null }) }));

const base = { id: 'p1', channelId: 'c1', userId: 'u1', createdAt: '2026-01-01T00:00:00.000Z', status: 'published', visibility: 'public' };
const options = [{ id: 'a', text: 'Makkah <early>', votes: 0, percentage: 0 }, { id: 'b', text: 'Madinah?', votes: 0, percentage: 0 }];

it.each([
  ['poll', () => <PollPost isRTL locale="ar" post={{ ...base, type: 'poll', poll: { question: 'Which first?', multipleChoice: false, totalVotes: 0, options } } as unknown as CommunityPost} />],
  ['quiz', () => <QuizPost isRTL locale="ar" post={{ ...base, type: 'quiz', quiz: { question: 'Which first?', correctOptionId: 'a', totalAttempts: 0, correctAttempts: 0, options } } as unknown as CommunityPost} />],
])('%s', (kind, view) => {
  render(view());
  expect(screen.getByText('Which first?')).toHaveAttribute('dir', 'auto');
  for (const o of options) expect(screen.getByText(o.text).tagName).toBe('BDI');
  if (kind === 'quiz') expect(screen.getByText(/محاولة/)).toHaveTextContent('٠ محاولة');
});
