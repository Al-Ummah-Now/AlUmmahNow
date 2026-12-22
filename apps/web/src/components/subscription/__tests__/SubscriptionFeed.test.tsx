/** @jest-environment jsdom */
/** The Subscriptions page: what came since the last visit, then the rest (#375). */
import React from 'react';
import { render, screen, within } from '@testing-library/react';

const mockFeed = jest.fn();
const mockSince = jest.fn();
jest.mock('@/lib/api/channels', () => ({ getSubscriptionFeed: () => mockFeed() }));
jest.mock('@/lib/subscriptions/visits', () => ({ visitFeed: (...a: unknown[]) => mockSince(...a) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/components/AuthProvider/authContext', () => { const user = { id: 'u1' }; return { useAuth: () => ({ user }) }; });
jest.mock('@/components/help/HelpLink', () => ({ HelpLink: () => null }));
jest.mock('@/components/videoCard', () => ({ __esModule: true, default: ({ id }: { id: string }) => <span>{id}</span> }));
jest.mock('@/components/videoCard/rtl', () => ({ __esModule: true, default: () => null }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }) }));

import { SubscriptionFeed } from '../SubscriptionFeed';

const LAST = '2026-12-10T00:00:00.000Z';
beforeEach(() => {
  mockFeed.mockResolvedValue({ success: true, cursor: null, total: 3, lastVisitAt: LAST, data: [
    { id: 'v3', publishedAt: '2026-12-12T00:00:00.000Z' },
    // Uploaded before the visit, published after it: new to the viewer
    { id: 'v2', dateCreated: '2026-12-01T00:00:00.000Z', publishedAt: '2026-12-11T00:00:00.000Z' },
    { id: 'v1', dateCreated: '2026-12-09T00:00:00.000Z' },
  ] });
});

it('puts the videos published since the last visit first', async () => {
  mockSince.mockReturnValue(Date.parse(LAST));
  render(<SubscriptionFeed />);
  expect(within(await screen.findByTestId('feed-new')).getAllByText(/^v\d$/).map((e) => e.textContent)).toEqual(['v3', 'v2']);
  expect(screen.getByTestId('feed-earlier')).toHaveTextContent('v1');
  expect(screen.getByRole('heading', { name: 'New since your last visit' })).toBeInTheDocument();
  expect(mockSince).toHaveBeenCalledWith('u1', LAST);
});

it('has one plain list on a first visit, and when nothing is new', async () => {
  mockSince.mockReturnValue(null);
  render(<SubscriptionFeed />);
  expect((await screen.findByTestId('feed-earlier')).children).toHaveLength(3);
  expect(screen.queryByTestId('feed-earlier-heading')).not.toBeInTheDocument();
});
