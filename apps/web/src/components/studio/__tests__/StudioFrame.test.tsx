import { render, screen, within } from '@testing-library/react';
import type { StudioFeatures } from '@/lib/studio/nav';
import { StudioFrame } from '../StudioFrame';
import { STUDIO_EN } from '@al-ummah/shared-types';

let pathname = '/en/studio/c1/content/videos';

jest.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock('next/image', () => ({ __esModule: true, default: (props: { alt: string }) => <span>{props.alt}</span> }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: mockT, lang: 'en', isRTL: false }) }));
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => ({ user: { id: 'u1', channels: [] }, switchToChannel: jest.fn() }) }));

const mockT = { studio: STUDIO_EN, common: { moreTabs: 'More', moreTabsMenu: 'More tabs' } };
const channel = { id: 'c1', name: 'My channel', handle: 'mine' };

function frame(role: 'owner' | 'editor' | 'moderator', extra: Partial<typeof channel & { isHidden: boolean }> = {}, features: StudioFeatures = { live: true, upload: true }) {
  return render(<StudioFrame locale="en" role={role} channel={{ ...channel, ...extra }} features={features}><p>page body</p></StudioFrame>);
}

const rail = () => within(screen.getAllByRole('navigation', { name: STUDIO_EN.navLabel })[0]);

describe('StudioFrame', () => {
  beforeEach(() => { pathname = '/en/studio/c1/content/videos'; });

  it('shows the owner every item, linking to the first tab', () => {
    frame('owner', {}, { social: true });
    expect(rail().getAllByRole('link').map((a) => a.textContent)).toEqual(['Dashboard', 'Content', 'Analytics', 'Playlists', 'Customization', 'Social', 'Settings']);
    expect(screen.getByTestId('studio-nav-social')).toHaveAttribute('href', '/en/studio/c1/social');
    expect(screen.getByTestId('studio-nav-content')).toHaveAttribute('href', '/en/studio/c1/content/videos');
    // Sections Studio hasn't rebuilt open the channel settings page, never a dead end
    expect(screen.getByTestId('studio-nav-playlists')).toHaveAttribute('href', '/en/settings/channel/c1/playlists');
    expect(screen.getByTestId('studio-nav-settings')).toHaveAttribute('href', '/en/settings/channel/c1');
    expect(screen.getByTestId('studio-tab-posts')).toHaveAttribute('href', '/en/settings/channel/c1/community');
  });

  it('names the channel switcher by its visible channel name (WCAG 2.5.3 label in name)', () => {
    frame('owner');
    const switcher = screen.getAllByTestId('studio-switcher')[0];
    expect(switcher).not.toHaveAttribute('aria-label');
    expect(switcher).toHaveAccessibleName(`${STUDIO_EN.switcher.label}: My channel @mine`);
  });

  it('pins the rail under the 4rem header and runs it to the bottom of the screen', () => {
    frame('owner');
    const aside = screen.getByTestId('studio-rail');
    expect(aside).toHaveClass('sticky', 'top-16', 'h-[calc(100dvh-4rem)]');
  });

  it('uploads to this channel', () => {
    frame('owner');
    expect(screen.getAllByTestId('studio-upload')[0]).toHaveAttribute('href', '/en/upload?channel=c1');
  });

  it('hides the rail, phone menu, tabs and Upload only on the video edit route', () => {
    pathname = '/en/studio/c1/content/videos/v1/edit';
    const editor = frame('owner');
    for (const id of ['studio-rail', 'studio-open-menu', 'studio-tabs', 'studio-upload']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    expect(screen.getByRole('main')).toHaveTextContent('page body');
    editor.unmount();

    pathname = '/en/studio/c1/content/videos/v1/analytics';
    frame('owner');
    expect(screen.getByTestId('studio-open-menu')).toBeInTheDocument();
    expect(screen.getByTestId('studio-upload')).toBeInTheDocument();
  });

  it('removes what a role can\'t reach', () => {
    frame('editor');
    expect(rail().getAllByRole('link').map((a) => a.textContent)).toEqual(['Dashboard', 'Content', 'Playlists']);
    expect(screen.queryByTestId('studio-tab-live')).toBeNull();
  });

  it('uploads off for the channel (no creator tier): no Upload in the rail', () => {
    frame('owner', {}, { live: true, upload: false });
    expect(screen.queryByTestId('studio-upload')).toBeNull();
  });

  it('offers no Upload to a moderator', () => {
    frame('moderator');
    expect(screen.queryByText('Upload')).toBeNull();
    // Content opens on Live, the only tab a moderator has
    expect(screen.getByTestId('studio-nav-content')).toHaveAttribute('href', '/en/studio/c1/content/live');
  });

  it('live off for the channel: no Go live in the rail and no Live tab', () => {
    pathname = '/en/studio/c1/content/videos';
    frame('owner', {}, { live: false });
    expect(screen.queryByTestId('studio-golive-link')).toBeNull();
    expect(screen.queryByTestId('studio-tab-live')).toBeNull();
  });

  it('live on: Go live in the rail', () => {
    frame('owner');
    expect(screen.getAllByTestId('studio-golive-link')[0]).toHaveAttribute('href', '/en/studio/c1/content/live');
  });

  it('marks the current page and tab', () => {
    frame('owner');
    expect(screen.getByTestId('studio-nav-content')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('studio-tab-videos')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('studio-tab-posts')).not.toHaveAttribute('aria-current');
  });

  it('renders the page', () => {
    frame('owner');
    expect(screen.getByRole('main')).toHaveTextContent('page body');
  });

  it('says when the channel is hidden', () => {
    frame('owner', { isHidden: true });
    expect(screen.getByRole('status')).toHaveTextContent(STUDIO_EN.channelHidden);
  });
});
