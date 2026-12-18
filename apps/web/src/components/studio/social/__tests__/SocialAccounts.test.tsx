import { render, screen } from '@testing-library/react';
import { STUDIO_EN } from '@al-ummah/shared-types';
import { SocialAccounts } from '../SocialAccounts';
import type { SocialOverview } from '@/lib/studio/social';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: { studio: STUDIO_EN } }) }));
jest.mock('@/lib/studio/social-client', () => ({ socialClient: {} }));
jest.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => ({ confirm: jest.fn(), dialog: null }) }));

const off = { available: false, configured: false };
const on = { available: true, configured: true };

describe('SocialAccounts, networks the site has not set up', () => {
  it('shows only the networks people can connect: no "not available" text, no disabled button', () => {
    const networks = { x: off, telegram: on, bluesky: { available: false, configured: true }, mastodon: on } as SocialOverview['networks'];
    render(<SocialAccounts channelId="c1" locale="en" accounts={[]} networks={networks} onAccounts={() => {}} />);
    expect(screen.queryByTestId('social-network-x')).toBeNull();
    expect(screen.queryByTestId('social-network-bluesky')).toBeNull();
    expect(screen.getByTestId('social-network-telegram')).toBeInTheDocument();
    expect(screen.getByTestId('social-connect-mastodon')).toBeEnabled();
    expect(screen.queryByText(/not available|paused by the site/i)).toBeNull();
  });

  it('no network at all: no empty list', () => {
    const networks = { x: off, telegram: off, bluesky: off, mastodon: off } as SocialOverview['networks'];
    render(<SocialAccounts channelId="c1" locale="en" accounts={[]} networks={networks} onAccounts={() => {}} />);
    expect(screen.queryByRole('list')).toBeNull();
  });
});

describe('SocialAccounts, community posts with cards or photos (owner 2026-12-15)', () => {
  const account = (network: 'x' | 'telegram' | 'bluesky' | 'mastodon', enabled: boolean) => ({
    id: `a-${network}`,
    channelId: 'c1',
    network,
    handle: '@noor',
    displayName: 'Noor',
    language: 'en' as const,
    status: 'active' as const,
    connectedAt: '2026-12-15T00:00:00.000Z',
    rules: [{ event: 'post' as const, enabled, format: 'link' as const, includeLink: false }],
  });
  const networks = { x: on, telegram: on, bluesky: on, mastodon: on } as SocialOverview['networks'];

  it('says how each network takes the images of a post: Telegram albums of 10, threads of 4 elsewhere', () => {
    render(<SocialAccounts channelId="c1" locale="en" accounts={(['telegram', 'x', 'bluesky', 'mastodon'] as const).map((n) => account(n, true))} networks={networks} onAccounts={() => {}} />);
    const notes = screen.getAllByTestId('social-rule-post-images').map((n) => n.textContent);
    expect(notes).toEqual([
      'Posts with cards or photos go as photo albums, in order, up to 10 in each. A text longer than 1,024 characters follows as a reply.',
      'Posts with cards or photos go with their images and alt text, 4 in each post; the rest follow as replies. Each reply is billed as a post.',
      'Posts with cards or photos go with their images and alt text, 4 in each post; the rest follow as replies. Each image can be up to 1 MB.',
      'Posts with cards or photos go with their images and descriptions, as many in each post as your server allows (usually 4); the rest follow as replies.',
    ]);
  });

  it('no note while community posts are off for the account', () => {
    render(<SocialAccounts channelId="c1" locale="en" accounts={[account('telegram', false)]} networks={networks} onAccounts={() => {}} />);
    expect(screen.queryByTestId('social-rule-post-images')).toBeNull();
  });
});
