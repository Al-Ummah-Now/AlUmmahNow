import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { STUDIO_EN, type ImportSourceView } from '@al-ummah/shared-types';
import { SocialBlogImports } from '../SocialBlogImports';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: { studio: STUDIO_EN } }) }));
jest.mock('@/components/ui/confirm-dialog', () => ({
  useConfirm: () => ({ confirm: jest.fn().mockResolvedValue(true), dialog: null }),
}));
jest.mock('@/lib/studio/social-client', () => ({
  socialClient: {
    createRssSource: jest.fn(),
    updateRssSource: jest.fn(),
    deleteRssSource: jest.fn(),
    syncRssSource: jest.fn(),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { socialClient } = require('@/lib/studio/social-client') as {
  socialClient: {
    createRssSource: jest.Mock;
    updateRssSource: jest.Mock;
    deleteRssSource: jest.Mock;
    syncRssSource: jest.Mock;
  };
};

const makeSource = (over: Partial<ImportSourceView> = {}): ImportSourceView => ({
  id: 'isrc_1',
  channelId: 'ch1',
  network: 'rss',
  address: 'https://blog.example.org/feed.xml',
  label: 'My Blog',
  auth: 'recorded',
  socialAccountId: null,
  ytImportId: null,
  permission: { by: 'Channel owner (Studio)', note: 'Added directly in Studio', at: '2026-12-20T00:00:00.000Z' },
  schedule: 'daily',
  importMode: 'summary_link',
  enabled: true,
  nextSyncAt: null,
  lastSyncAt: null,
  lastJobId: null,
  lastError: null,
  counts: { posted: 4 },
  createdBy: 'usr_owner',
  createdAt: '2026-12-20T00:00:00.000Z',
  updatedAt: '2026-12-20T00:00:00.000Z',
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('SocialBlogImports', () => {
  it('adds a blog RSS feed with Full post mode chosen in the dialog', async () => {
    const created = makeSource({ id: 'isrc_new', importMode: 'full_post', schedule: 'hourly' });
    socialClient.createRssSource.mockResolvedValue({ ok: true, data: { source: created } });
    const onSources = jest.fn();

    render(<SocialBlogImports channelId="ch1" locale="en" sources={[]} onSources={onSources} />);

    fireEvent.click(screen.getByTestId('social-blog-import-add'));
    fireEvent.change(screen.getByLabelText(STUDIO_EN.social.blogImports.url), { target: { value: 'https://blog.example.org/feed.xml' } });
    fireEvent.change(screen.getByTestId('social-blog-import-mode'), { target: { value: 'full_post' } });
    fireEvent.change(screen.getByTestId('social-blog-import-schedule'), { target: { value: 'hourly' } });
    fireEvent.click(screen.getByTestId('social-blog-import-create'));

    await waitFor(() =>
      expect(socialClient.createRssSource).toHaveBeenCalledWith('ch1', {
        address: 'https://blog.example.org/feed.xml',
        schedule: 'hourly',
        importMode: 'full_post',
      }),
    );
    expect(onSources).toHaveBeenCalledWith([created]);
  });

  it('switches import mode, triggers sync now, and removes a feed', async () => {
    const src = makeSource();
    const updated = makeSource({ importMode: 'full_post' });
    socialClient.updateRssSource.mockResolvedValue({ ok: true, data: { source: updated } });
    socialClient.syncRssSource.mockResolvedValue({ ok: true, data: { jobId: 'job-1', status: 'queued' } });
    socialClient.deleteRssSource.mockResolvedValue({ ok: true, data: { ok: true } });
    const onSources = jest.fn();

    render(<SocialBlogImports channelId="ch1" locale="en" sources={[src]} onSources={onSources} />);

    fireEvent.change(screen.getByTestId('social-blog-mode-isrc_1'), { target: { value: 'full_post' } });
    await waitFor(() => expect(socialClient.updateRssSource).toHaveBeenCalledWith('ch1', 'isrc_1', { importMode: 'full_post' }));
    expect(onSources).toHaveBeenCalledWith([updated]);

    // The buttons are off until the action before has finished
    await waitFor(() => expect(screen.getByTestId('social-blog-sync-isrc_1')).toBeEnabled());
    fireEvent.click(screen.getByTestId('social-blog-sync-isrc_1'));
    await waitFor(() => expect(socialClient.syncRssSource).toHaveBeenCalledWith('ch1', 'isrc_1'));
    expect(await screen.findByText(STUDIO_EN.social.blogImports.syncQueued)).toBeInTheDocument();

    // The buttons are off until the action before has finished
    await waitFor(() => expect(screen.getByTestId('social-blog-remove-isrc_1')).toBeEnabled());
    fireEvent.click(screen.getByTestId('social-blog-remove-isrc_1'));
    await waitFor(() => expect(socialClient.deleteRssSource).toHaveBeenCalledWith('ch1', 'isrc_1'));
    expect(onSources).toHaveBeenCalledWith([]);
  });
});
