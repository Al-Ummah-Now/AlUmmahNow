import { render, screen } from '@testing-library/react';
import { STUDIO_EN, type SocialDeliveryView } from '@al-ummah/shared-types';
import { SocialDeliveries } from '../SocialDeliveries';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: { studio: STUDIO_EN } }) }));
jest.mock('@/lib/studio/social-client', () => {
  const { socialFailureReason } = jest.requireActual('@al-ummah/shared-types');
  return { socialClient: { retry: jest.fn() }, reasonKey: socialFailureReason, linkFixes: () => false };
});
jest.mock('@/components/RelativeDate', () => ({ RelativeDate: () => <span>now</span> }));

const base: SocialDeliveryView = {
  id: 'd1', accountId: 'a1', network: 'x', handle: 'noor', event: 'post', entityId: 'p1', entityTitle: 'Ten sayings on patience',
  format: 'link', status: 'failed', attempts: 3, createdAt: '2026-12-15T10:00:00Z', updatedAt: '2026-12-15T10:01:00Z',
};

describe('SocialDeliveries, a cards post', () => {
  it('a thread that stopped part way says how far it got', () => {
    render(<SocialDeliveries channelId="c1" locale="en" onDeliveries={() => {}} deliveries={[{ ...base, error: 'rate_limited: X refused the post (2 of 3 posts went out; Retry carries on from there)' }]} />);
    expect(screen.getByTestId('social-delivery-partial')).toHaveTextContent('2 of 3 posts went out');
  });

  it('an image too large for the network is explained, with no progress line when nothing went out', () => {
    render(<SocialDeliveries channelId="c1" locale="en" onDeliveries={() => {}} deliveries={[{ ...base, network: 'mastodon', error: 'image_too_large: image 4 is 17.2 MB; Mastodon takes images up to 16.0 MB' }]} />);
    expect(screen.getByTestId('social-delivery-reason')).toHaveTextContent(STUDIO_EN.social.deliveries.reasons.image_too_large);
    expect(screen.queryByTestId('social-delivery-partial')).toBeNull();
  });
});

describe('SocialDeliveries, a post to X waiting for the site cap', () => {
  it('is just "Waiting": no reason, no word of a cap or a budget (owner rule 2026-12-20)', () => {
    render(<SocialDeliveries channelId="c1" locale="en" onDeliveries={() => {}} deliveries={[{ ...base, status: 'queued' }]} />);
    expect(screen.getByTestId('social-delivery')).toHaveTextContent(STUDIO_EN.social.deliveries.status.queued);
    expect(screen.queryByTestId('social-delivery-reason')).toBeNull();
    expect(screen.getByTestId('social-deliveries').textContent).not.toMatch(/cap|budget|used up|limit/i);
  });

  it('an older answer that still carries the cap reason shows no reason line', () => {
    render(<SocialDeliveries channelId="c1" locale="en" onDeliveries={() => {}} deliveries={[{ ...base, status: 'blocked', error: 'x_budget_reached' }]} />);
    expect(screen.queryByTestId('social-delivery-reason')).toBeNull();
    expect(screen.getByTestId('social-deliveries').textContent).not.toMatch(/cap|budget|used up|next month/i);
  });

  it('the Studio strings have no X cap reason at all', () => {
    expect(Object.keys(STUDIO_EN.social.deliveries.reasons)).not.toContain('x_budget_reached');
  });
});
