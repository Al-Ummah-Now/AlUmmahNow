/** @jest-environment jsdom */
/** The open menu's subscribed channels (#375). The menu is on every page: closed, it asks for nothing. */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';

jest.mock('@/services/api/subscriptions', () => ({ SubscriptionsService: { menu: jest.fn() } }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en' }) }));

import { SubscriptionRail } from '../SubscriptionRail';
import { resetSubscriptionMenu } from '@/lib/subscriptions/menu-store';
import { SubscriptionsService } from '@/services/api/subscriptions';

const service = SubscriptionsService as unknown as Record<'list' | 'menu' | 'visit', jest.Mock>;

const channel = (id: string, over = {}) => ({ id, name: `Channel ${id}`, handle: `ch-${id}`, isLive: false, hasNew: false, ...over });

beforeEach(() => {
  resetSubscriptionMenu();
  sessionStorage.clear();
  service.menu.mockReset().mockResolvedValue({ data: [channel('a', { isLive: true, hasNew: true }), channel('b', { hasNew: true }), channel('c')], total: 40 });
});

it('asks for nothing while closed or signed out', () => {
  const { container, rerender } = render(<SubscriptionRail userId="u1" open={false} pathname="/en" />);
  rerender(<SubscriptionRail userId={null} open pathname="/en" />);
  expect(container).toBeEmptyDOMElement();
  expect(service.menu).not.toHaveBeenCalled();
});

it('lists the channels with what is live and new in words, and asks once however often it opens', async () => {
  const { rerender } = render(<SubscriptionRail userId="u1" open pathname="/en/@ch-b" />);
  expect(screen.getAllByTestId('nav-subscriptions-loading').length).toBeGreaterThan(0);
  await waitFor(() => expect(screen.getAllByTestId('nav-subscription')).toHaveLength(3));
  const [live, fresh, quiet] = screen.getAllByTestId('nav-subscription');
  expect(within(live).getByText('Live')).toBeInTheDocument();
  expect(within(fresh).getByText('New videos')).toBeInTheDocument();
  expect(fresh).toHaveAttribute('aria-current', 'page');
  expect(quiet).toHaveTextContent(/Channel c$/);
  expect(screen.getByTestId('nav-subscriptions-all')).toHaveAttribute('href', '/en/subscriptions/manage');
  for (const open of [false, true, false, true]) rerender(<SubscriptionRail userId="u1" open={open} pathname="/en" />);
  expect(service.menu).toHaveBeenCalledTimes(1);
});

it('keeps the link when the list cannot be read, and is not there without subscriptions', async () => {
  service.menu.mockResolvedValueOnce(null);
  const { container, rerender } = render(<SubscriptionRail userId="u1" open pathname="/en" />);
  await waitFor(() => expect(screen.queryByTestId('nav-subscriptions-loading')).not.toBeInTheDocument());
  expect(screen.getByTestId('nav-subscriptions-all')).toBeInTheDocument();
  service.menu.mockResolvedValueOnce({ data: [], total: 0 });
  rerender(<SubscriptionRail userId="u2" open pathname="/en" />);
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});
