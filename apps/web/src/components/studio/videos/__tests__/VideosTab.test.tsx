import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BULK_EDIT_EN, STUDIO_EN, fillTemplate } from '@al-ummah/shared-types';
import { VideosTab } from '../VideosTab';

/** The address the page is opened with; what the page writes there is read back, as Next does */
const setSearch = (search: string) => window.history.replaceState(null, '', `/en/studio/c1/content/videos${search && `?${search}`}`);
const address = () => window.location.pathname + window.location.search;
const list = jest.fn();
const counts = jest.fn();
const bulkDelete = jest.fn();

jest.mock('next/navigation', () => {
  const { useMemo, useSyncExternalStore } = jest.requireActual<typeof import('react')>('react');
  const heard = new Set<() => void>();
  const write = window.history.replaceState.bind(window.history);
  window.history.replaceState = (...args) => { write(...args); heard.forEach((tell) => tell()); };
  const listen = (tell: () => void) => { heard.add(tell); return () => heard.delete(tell); };
  return {
    usePathname: () => '/en/studio/c1/content/videos',
    useRouter: () => ({ push: jest.fn(), prefetch: jest.fn() }),
    useSearchParams: () => {
      const search = useSyncExternalStore(listen, () => window.location.search);
      return useMemo(() => new URLSearchParams(search), [search]);
    },
  };
});
jest.mock('next/dynamic', () => function mockDynamic() {
  return function MockCalendar() {
    return <div data-testid="calendar" />;
  };
});
// A real <img> that reports a failed load, so the thumbnail fallback can be seen
// eslint-disable-next-line @next/next/no-img-element
jest.mock('next/image', () => ({ __esModule: true, default: ({ src, alt, onError }: { src: string; alt: string; onError?: () => void }) => <img src={src} alt={alt} onError={onError} data-testid="thumb-img" /> }));
jest.mock('@/lib/studio/retention-client', () => ({ useRestoreDays: () => 30 }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: { studio: mockStudio, bulkEdit: mockBulkEdit, common: { cancel: 'Cancel' } }, lang: 'en', isRTL: false }) }));
jest.mock('@/lib/studio/content-client', () => ({
  ...jest.requireActual('@/lib/studio/content-client'),
  // The tab reads the API directly (no Server Actions); a null page is a failed request
  fetchContentPage: (...args: unknown[]) => list(...args).then((page: unknown) => { if (!page) throw new Error('failed'); return page; }),
  fetchContentCounts: (...args: unknown[]) => counts(...args),
}));
jest.mock('@/lib/api/videos', () => ({ bulkDeleteVideos: (...args: unknown[]) => bulkDelete(...args), bulkUpdateVideos: jest.fn() }));
jest.mock('@/lib/api/scheduling', () => ({ cancelSchedule: jest.fn(), publishNow: jest.fn() }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), info: jest.fn() } }));
const panel = jest.fn();
jest.mock('@/components/bulkEdit/BulkEditPanel', () => ({
  BulkEditPanel: (props: { open: boolean; videos: Array<{ id: string }> }) => {
    panel(props);
    return props.open ? <div data-testid="bulk-edit-panel">{props.videos.map((v) => v.id).join(',')}</div> : null;
  },
}));
let mockFeatures: Record<string, boolean> = { bulkSchedule: true, upload: true };
const mockRefreshFeatures = jest.fn();
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: mockFeatures }), refreshFeatures: (...args: unknown[]) => mockRefreshFeatures(...args) }));
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => ({ user: { channels: [{ id: 'c1', name: 'Noor', nameLocalized: { ar: 'نور' } }] } }) }));
jest.mock('@/hooks/useChannelPlaylists', () => ({ useChannelPlaylists: () => ({ playlists: [{ id: 'p1' }], loading: false, failed: false, create: jest.fn() }) }));
jest.mock('@/components/playlists/AddToPlaylistDialog', () => ({
  __esModule: true,
  default: ({ open, videos }: { open: boolean; videos: Array<{ id: string }> }) =>
    open ? <div data-testid="add-to-playlist">{videos.map((v) => v.id).join(',')}</div> : null,
}));
jest.mock('../DeletedVideos', () => ({ DeletedVideos: () => <div data-testid="studio-deleted" /> }));
jest.mock('../BulkDialogs', () => ({
  BulkScheduleDialog: ({ open, onDone }: { open: boolean; onDone: (result: unknown) => void }) =>
    open ? <button onClick={() => onDone({ entitlement: 'studio.bulkSchedule', limit: null, current: null })}>refused</button> : null,
}));
jest.mock('../BulkTranscribeDialog', () => ({
  BulkTranscribeDialog: ({ open, videoIds, onClose, onFeatureOff }: { open: boolean; videoIds: string[] | null; onClose: () => void; onFeatureOff: () => void }) =>
    open ? <div data-testid="transcribe-dialog" data-videos={videoIds?.join(',') ?? 'channel'}><button onClick={onClose}>close</button><button onClick={onFeatureOff}>off</button></div> : null,
}));
jest.mock('@/components/calendar/ViewSwitcher', () => ({ ViewSwitcher: () => <div data-testid="view-switcher" /> }));
jest.mock('@/components/calendar/CalendarControls', () => ({ CalendarControls: () => null }));
jest.mock('@/components/calendar/utils/dateFormatters', () => ({ navigateNext: jest.fn(), navigatePrevious: jest.fn() }));

const mockStudio = STUDIO_EN;
const mockBulkEdit = BULK_EDIT_EN;
const video = (id: string, extra = {}) => ({ id, title: `Video ${id}`, dateCreated: '2026-01-01T00:00:00.000Z', views: 3, commentsCount: 1, likesCount: 2, isPublic: true, studioStatus: 'published', ...extra });
const ZERO = { all: 2, published: 2, scheduled: 0, drafts: 0, processing: 0, failed: 0 };

/** Radix menus open on a keyboard press in jsdom (no real pointer events) */
function openMenu(testId: string) {
  fireEvent.keyDown(screen.getByTestId(testId), { key: 'Enter' });
}

/** The phone sheet: plain buttons, the same choices as the desktop Filter menu */
async function openSheet() {
  fireEvent.click(screen.getByTestId('studio-videos-filters-toggle'));
  return screen.findByTestId('studio-videos-filter-sheet');
}

function renderTab(role: 'owner' | 'editor' | 'moderator' = 'owner') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><VideosTab locale="en" channelId="c1" role={role} /></QueryClientProvider>);
}

describe('VideosTab', () => {
  beforeEach(() => {
    setSearch('');
    mockFeatures = { bulkSchedule: true, upload: true };
    jest.clearAllMocks();
    counts.mockResolvedValue(ZERO);
    list.mockResolvedValue({ items: [video('a'), video('b', { isPublic: false })], cursor: null });
    bulkDelete.mockResolvedValue({ summary: { succeeded: 1, failed: 0 } });
  });

  it('lists the videos of the status in the URL, with counts', async () => {
    setSearch('status=drafts');
    renderTab();
    expect(await screen.findAllByTestId('studio-video-row')).toHaveLength(2);
    expect(list.mock.calls[0][1]).toMatchObject({ status: 'drafts' });
    // A status other than All is a chip of the one bar
    const chip = screen.getByTestId('studio-filter-chip-status');
    expect(chip).toHaveTextContent('Status: Drafts');
    expect(chip).toHaveAttribute('data-active', 'true');
    const sheet = await openSheet();
    await waitFor(() => expect(within(sheet).getByTestId('studio-sheet-status-published')).toHaveTextContent('Published (2)'));
    expect(within(sheet).getByTestId('studio-sheet-status-drafts')).toHaveAttribute('aria-pressed', 'true');
    expect(within(sheet).getByTestId('studio-sheet-status-all')).toHaveAttribute('aria-pressed', 'false');
  });

  it('Transcribe shows while transcription is on, to roles that edit videos', async () => {
    const { unmount } = renderTab();
    await screen.findAllByTestId('studio-video-row');
    expect(screen.queryByTestId('studio-transcribe')).toBeNull();
    unmount();
    mockFeatures = { captionsTranscribe: true };
    const moderator = renderTab('moderator');
    await screen.findAllByTestId('studio-video-row');
    expect(screen.queryByTestId('studio-transcribe')).toBeNull();
    moderator.unmount();
    renderTab('editor');
    fireEvent.click(await screen.findByTestId('studio-transcribe'));
    fireEvent.click(within(screen.getByTestId('transcribe-dialog')).getByText('off'));
    expect(screen.queryByTestId('transcribe-dialog')).toBeNull();
    expect(mockRefreshFeatures).toHaveBeenCalledWith('c1');
  });

  it('Transcribe covers the channel, the selection, or one row from its menu', async () => {
    mockFeatures = { captionsTranscribe: true };
    renderTab();
    const rows = await screen.findAllByTestId('studio-video-row');
    const dialog = () => screen.getByTestId('transcribe-dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
    expect(dialog()).toHaveAttribute('data-videos', 'channel');
    fireEvent.click(within(dialog()).getByText('close'));
    fireEvent.click(within(rows[0]).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
    expect(dialog()).toHaveAttribute('data-videos', 'a');
    fireEvent.click(within(dialog()).getByText('close'));
    fireEvent.keyDown(within(rows[0]).getByTestId('studio-video-actions'), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Transcribe' }));
    expect(dialog()).toHaveAttribute('data-videos', 'a');
  });

  it('the action bar keeps its icons in one order; those that need a selection say so and do nothing without one', async () => {
    mockFeatures = { captionsTranscribe: true, bulkSchedule: true };
    renderTab();
    const rows = await screen.findAllByTestId('studio-video-row');
    const bar = screen.getByRole('group', { name: STUDIO_EN.videos.bulk.toolbar });
    const names = () => within(bar).getAllByRole('button').map((button) => button.getAttribute('aria-label'));
    const order = ['Edit', 'Transcribe', 'Add to playlist', 'Schedule', 'Replace titles with suggestions', 'Delete'];
    expect(names()).toEqual(order);
    expect(bar.textContent).not.toMatch(/Edit|Transcribe/);
    const remove = within(bar).getByRole('button', { name: 'Delete' });
    expect(remove).toHaveAttribute('aria-disabled', 'true');
    expect(remove).toHaveAccessibleDescription('Select videos first');
    fireEvent.click(remove);
    expect(screen.queryByTestId('studio-confirm-delete')).toBeNull();
    fireEvent.click(within(rows[0]).getByRole('checkbox'));
    expect(names()).toEqual([...order, 'Clear selection']);
    expect(remove).not.toHaveAttribute('aria-disabled');
  });

  it('the link from a video’s Subtitles section opens it, and closing drops the parameter', async () => {
    setSearch('status=published&transcribe=1');
    mockFeatures = { captionsTranscribe: true };
    renderTab();
    fireEvent.click(within(await screen.findByTestId('transcribe-dialog')).getByText('close'));
    expect(screen.queryByTestId('transcribe-dialog')).toBeNull();
    expect(address()).toBe('/en/studio/c1/content/videos?status=published');
  });

  it('the search box shows a short placeholder that never clips, and keeps the full name', async () => {
    renderTab();
    const box = await screen.findByTestId('studio-videos-search');
    expect(box).toHaveAttribute('placeholder', 'Search');
    expect(box).toHaveAccessibleName('Search your videos');
  });

  it('a thumbnail that fails to load shows the placeholder tile, never a broken image', async () => {
    list.mockResolvedValue({ items: [video('a', { thumbnailUrl: 'https://img.example/a.jpg' }), video('b', { thumbnailUrl: '' })], cursor: null });
    renderTab();
    const [loaded, none] = await screen.findAllByTestId('studio-video-row');
    expect(within(none).getByTestId('video-thumbnail-placeholder')).toHaveAttribute('aria-hidden', 'true');
    const img = within(loaded).getByTestId('thumb-img');
    fireEvent.error(img);
    await waitFor(() => expect(within(loaded).queryByTestId('thumb-img')).not.toBeInTheDocument());
    // Decorative (the title is beside it): no unnamed image for screen readers
    expect(within(loaded).getByTestId('video-thumbnail-placeholder')).toHaveAttribute('aria-hidden', 'true');
    expect(within(loaded).getByTestId('video-thumbnail-placeholder')).not.toHaveAttribute('role');
  });

  it('All is the default: every video, each row with its own status, and its count', async () => {
    list.mockResolvedValue({ items: [video('a'), video('d', { studioStatus: 'drafts', isDraft: true })], cursor: null });
    renderTab();
    const rows = await screen.findAllByTestId('studio-video-row');
    // Sent as status=all: an omitted status is Published for the API (older clients)
    expect(list.mock.calls[0][1]).toMatchObject({ status: 'all' });
    expect(screen.queryByTestId('studio-filter-chip-status')).not.toBeInTheDocument();
    expect(within(rows[0]).getByTestId('studio-video-status')).toHaveTextContent('Published');
    expect(within(rows[1]).getByTestId('studio-video-status')).toHaveTextContent('Drafts');
    const sheet = await openSheet();
    await waitFor(() => expect(within(sheet).getByTestId('studio-sheet-status-all')).toHaveTextContent('All (2)'));
    expect(within(sheet).getByTestId('studio-sheet-status-all')).toHaveAttribute('aria-pressed', 'true');
  });

  it('All follows a video that is being processed until it is published, then stops asking', async () => {
    jest.useFakeTimers();
    try {
      list.mockResolvedValue({ items: [video('a', { studioStatus: 'processing' })], cursor: null });
      counts.mockResolvedValue({ ...ZERO, all: 1, published: 0, processing: 1 });
      renderTab();
      expect(await screen.findByTestId('studio-video-row')).toHaveTextContent('Processing');
      list.mockResolvedValue({ items: [video('a')], cursor: null });
      counts.mockResolvedValue({ ...ZERO, all: 1, published: 1 });
      await act(() => jest.advanceTimersByTimeAsync(16_000));
      expect(screen.getByTestId('studio-video-row')).not.toHaveTextContent('Processing');
      const asked = list.mock.calls.length;
      await act(() => jest.advanceTimersByTimeAsync(60_000));
      expect(list.mock.calls).toHaveLength(asked);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a chosen status or value picked again turns off (back to All / Any)', async () => {
    setSearch('status=drafts&type=shorts');
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    const sheet = await openSheet();
    fireEvent.click(within(sheet).getByTestId('studio-sheet-status-drafts'));
    expect(address()).toBe('/en/studio/c1/content/videos?type=shorts');
    fireEvent.click(within(sheet).getByTestId('studio-sheet-type-shorts'));
    expect(address()).toBe('/en/studio/c1/content/videos');
  });

  it('shows the message for an empty status', async () => {
    setSearch('status=failed');
    list.mockResolvedValue({ items: [], cursor: null });
    renderTab();
    expect(await screen.findByTestId('studio-videos-empty')).toHaveTextContent(STUDIO_EN.videos.empty.failed);
  });

  it('offers to clear filters when they match nothing', async () => {
    setSearch('visibility=private');
    list.mockResolvedValue({ items: [], cursor: null });
    renderTab();
    expect(await screen.findByTestId('studio-videos-empty')).toHaveTextContent(STUDIO_EN.videos.empty.filtered);
  });

  it('keeps the status in the URL when it changes', async () => {
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    const sheet = await openSheet();
    fireEvent.click(within(sheet).getByTestId('studio-sheet-status-scheduled'));
    expect(address()).toBe('/en/studio/c1/content/videos?status=scheduled');
  });

  it('shows Retry when loading fails, and recovers', async () => {
    // The list retries once by itself before showing Retry
    list.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: STUDIO_EN.videos.retry }, { timeout: 4000 }));
    expect(await screen.findAllByTestId('studio-video-row')).toHaveLength(2);
  });

  it('shows the bulk bar and deletes after confirmation', async () => {
    renderTab();
    const rows = await screen.findAllByTestId('studio-video-row');
    fireEvent.click(within(rows[0]).getByRole('checkbox'));
    expect(screen.getByTestId('studio-bulk-bar')).toHaveTextContent('1 selected');
    fireEvent.click(within(screen.getByTestId('studio-bulk-bar')).getByRole('button', { name: STUDIO_EN.videos.bulk.delete }));
    expect(await screen.findByTestId('studio-confirm-delete')).toHaveTextContent(fillTemplate('en', STUDIO_EN.videos.confirmDelete.body, { days: 30 }));
    fireEvent.click(screen.getByTestId('studio-confirm-delete-confirm'));
    await waitFor(() => expect(bulkDelete).toHaveBeenCalledWith(['a'], { channelId: 'c1' }));
    expect(await screen.findByRole('status')).toHaveTextContent('1 moved to Recently deleted.');
  });

  it('cancelling the confirmation deletes nothing', async () => {
    renderTab();
    const rows = await screen.findAllByTestId('studio-video-row');
    fireEvent.click(within(rows[0]).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('studio-bulk-delete'));
    fireEvent.click(await screen.findByTestId('studio-confirm-delete-cancel'));
    await waitFor(() => expect(screen.queryByTestId('studio-confirm-delete')).not.toBeInTheDocument());
    expect(bulkDelete).not.toHaveBeenCalled();
  });

  it('adds the selection to a playlist with the shared playlist dialog', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('checkbox', { name: STUDIO_EN.videos.selectAll }));
    fireEvent.click(screen.getByTestId('studio-bulk-playlist'));
    expect(await screen.findByTestId('add-to-playlist')).toHaveTextContent('a,b');
  });

  it('opens Recently deleted for roles that can delete, and only for them', async () => {
    setSearch('status=deleted');
    renderTab();
    expect(await screen.findByTestId('studio-deleted')).toBeInTheDocument();
    expect(screen.getByTestId('studio-filter-chip-status')).toHaveTextContent(`Status: ${STUDIO_EN.videos.trash.tab}`);
    const sheet = await openSheet();
    expect(within(sheet).getByTestId('studio-sheet-status-deleted')).toHaveAttribute('aria-pressed', 'true');
    expect(list).not.toHaveBeenCalled();
  });

  it('shows each set filter as one chip that × removes, and one Clear all for the rest', async () => {
    setSearch('status=drafts&visibility=private&uploaded=30d&q=patience&sort=views');
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    const visibility = screen.getByTestId('studio-filter-chip-visibility');
    expect(visibility).toHaveAttribute('data-active', 'true');
    expect(visibility).toHaveTextContent('Visibility: Private');
    expect(screen.getByTestId('studio-filter-chip-uploaded')).toHaveTextContent('Uploaded: Last 30 days');
    expect(screen.queryByTestId('studio-filter-chip-type')).not.toBeInTheDocument();
    // Sort is apart from the filters: never a chip, kept by Clear all
    expect(screen.getByTestId('studio-filter-sort')).toHaveAccessibleName('Sort by: Most viewed');
    expect(screen.getByTestId('studio-filter-sort')).toHaveTextContent('Most viewed');
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Uploaded: Last 30 days' }));
    expect(address()).toBe('/en/studio/c1/content/videos?status=drafts&q=patience&sort=views&visibility=private');
    // The status and one filter are left, at once
    expect(screen.getAllByTestId(/^studio-filter-chip-/)).toHaveLength(2);
    fireEvent.click(screen.getByTestId('studio-filter-clear'));
    expect(address()).toBe('/en/studio/c1/content/videos?sort=views');
  });

  it('a second change right after the first keeps both: a removed filter does not come back', async () => {
    setSearch('category=fiqh');
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    const sheet = await openSheet();
    // Both before React has drawn the first
    act(() => {
      within(sheet).getByTestId('studio-sheet-category-any').click();
      within(sheet).getByTestId('studio-sheet-language-en').click();
    });
    expect(address()).toBe('/en/studio/c1/content/videos?language=en');
    expect(screen.queryByTestId('studio-filter-chip-category')).not.toBeInTheDocument();
  });

  it('adds the title-suggestion filter from the one Filter menu', async () => {
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    expect(screen.queryByTestId('studio-select-caption-titles')).not.toBeInTheDocument();
    openMenu('studio-filter-add');
    const item = await screen.findByTestId('studio-has-caption-title');
    expect(item).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(item);
    expect(address()).toBe('/en/studio/c1/content/videos?hasTitleSuggestion=true');
  });

  it('phone: one Filters button with the count opens the sheet, where each choice is pressed or not', async () => {
    setSearch('type=shorts&language=ar');
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    const toggle = screen.getByTestId('studio-videos-filters-toggle');
    expect(toggle).toHaveTextContent('Filters (2)');
    expect(toggle).toHaveAttribute('data-active', 'true');
    fireEvent.click(toggle);
    const sheet = await screen.findByTestId('studio-videos-filter-sheet');
    expect(within(sheet).getByTestId('studio-sheet-type-shorts')).toHaveAttribute('aria-pressed', 'true');
    expect(within(sheet).getByTestId('studio-sheet-type-all')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(within(sheet).getByTestId('studio-sheet-duration-long'));
    expect(address()).toBe('/en/studio/c1/content/videos?type=shorts&duration=long&language=ar');
    fireEvent.click(within(sheet).getByTestId('studio-sheet-done'));
    await waitFor(() => expect(screen.queryByTestId('studio-videos-filter-sheet')).not.toBeInTheDocument());
  });

  it('no filter set: the phone button has no count and is not marked', async () => {
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    const toggle = screen.getByTestId('studio-videos-filters-toggle');
    expect(toggle).toHaveTextContent(/^Filters$/);
    expect(toggle).not.toHaveAttribute('data-active');
    expect(screen.queryAllByTestId(/^studio-filter-chip-/)).toHaveLength(0);
    expect(screen.queryByTestId('studio-filter-clear')).not.toBeInTheDocument();
  });

  it('Has duplicates: a filter with its count; each row opens its group\'s comparison', async () => {
    counts.mockResolvedValue({ ...ZERO, duplicates: 2 });
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    const sheet = await openSheet();
    const toggle = within(sheet).getByTestId('studio-sheet-duplicates');
    await waitFor(() => expect(toggle).toHaveTextContent('Has duplicates (2)'));
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    expect(address()).toBe('/en/studio/c1/content/videos?duplicates=true');
  });

  it('Has duplicates set: a chip, the list asked with duplicates=true, rows link to their group', async () => {
    setSearch('duplicates=true');
    list.mockResolvedValue({ items: [video('a', { attention: ['duplicate'], duplicateGroupId: 'g7' })], cursor: null });
    renderTab();
    const [row] = await screen.findAllByTestId('studio-video-row');
    expect(list.mock.calls[0][1]).toMatchObject({ duplicates: 'true' });
    expect(screen.getByTestId('studio-filter-chip-duplicates')).toHaveTextContent('Has duplicates');
    expect(within(row).getByRole('link', { name: 'Possible duplicate' })).toHaveAttribute('href', '/en/studio/c1/content/duplicates?group=g7');
  });

  it('Needs attention: each row says why, links to the fix and acts as its own status', async () => {
    setSearch('status=needs_attention');
    counts.mockResolvedValue({ ...ZERO, needs_attention: 2 });
    list.mockResolvedValue({ items: [
      video('a', { studioStatus: 'not_approved', attention: ['not_approved'] }),
      video('b', { studioStatus: 'published', attention: ['caption_failed', 'thumbnail_mismatch', 'duplicate'] }),
    ], cursor: null });
    renderTab();
    const rows = await screen.findAllByTestId('studio-video-row');
    expect(list.mock.calls[0][1]).toMatchObject({ status: 'needs_attention' });
    expect(screen.getByTestId('studio-filter-chip-status')).toHaveTextContent('Status: Needs attention');
    expect(within(rows[0]).getByTestId('studio-video-status')).toHaveTextContent('Not approved');
    expect(within(rows[1]).getByTestId('studio-video-status')).toHaveTextContent('Published');
    const reasons = within(rows[1]).getByRole('list', { name: STUDIO_EN.videos.attention.label });
    const links = within(reasons).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['Captions failed', 'Check thumbnail', 'Possible duplicate']);
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/en/studio/c1/content/videos/b/edit#video-edit-subtitles',
      '/en/studio/c1/content/videos/b/edit#video-edit-thumbnail',
      '/en/studio/c1/content/duplicates',
    ]);
    expect(within(rows[0]).getByRole('link', { name: 'Not approved' })).toHaveAttribute('href', '/en/studio/c1/content/videos?status=not_approved');
    // A published row keeps a published row's actions (View on site), not the empty set of a pseudo-status
    expect(within(rows[1]).getByTestId('studio-video-title').tagName).toBe('A');
  });

  it('reports a partial delete', async () => {
    bulkDelete.mockResolvedValue({ summary: { succeeded: 1, failed: 1 } });
    renderTab();
    fireEvent.click(await screen.findByRole('checkbox', { name: STUDIO_EN.videos.selectAll }));
    fireEvent.click(within(screen.getByTestId('studio-bulk-bar')).getByRole('button', { name: STUDIO_EN.videos.bulk.delete }));
    fireEvent.click(await screen.findByTestId('studio-confirm-delete-confirm'));
    expect(await screen.findByText('1 deleted, 1 could not be deleted.')).toBeInTheDocument();
  });

  it('bulk scheduling refused as off: no words, the features are read again', async () => {
    renderTab();
    const rows = await screen.findAllByTestId('studio-video-row');
    fireEvent.click(within(rows[0]).getByRole('checkbox'));
    fireEvent.click(within(screen.getByTestId('studio-bulk-bar')).getByRole('button', { name: STUDIO_EN.videos.bulk.schedule }));
    fireEvent.click(await screen.findByText('refused'));
    await waitFor(() => expect(mockRefreshFeatures).toHaveBeenCalledWith('c1'));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('bulk scheduling off for the channel: no Schedule in the bulk bar', async () => {
    mockFeatures = { bulkSchedule: false };
    renderTab();
    const rows = await screen.findAllByTestId('studio-video-row');
    fireEvent.click(within(rows[0]).getByRole('checkbox'));
    expect(within(screen.getByTestId('studio-bulk-bar')).queryByRole('button', { name: STUDIO_EN.videos.bulk.schedule })).toBeNull();
  });

  describe('uploads off for the channel (hidden when off)', () => {
    beforeEach(() => {
      mockFeatures = { bulkSchedule: true, upload: false };
    });

    it('an empty Published list has no Upload invitation', async () => {
      setSearch('status=published');
      list.mockResolvedValue({ items: [], cursor: null });
      renderTab();
      expect(await screen.findByTestId('studio-videos-empty')).toHaveTextContent(STUDIO_EN.videos.empty.published);
      expect(screen.queryByRole('link', { name: STUDIO_EN.upload })).toBeNull();
    });

    it('an empty Scheduled list does not mention uploading', async () => {
      setSearch('status=scheduled');
      list.mockResolvedValue({ items: [], cursor: null });
      renderTab();
      expect(await screen.findByTestId('studio-videos-empty')).toHaveTextContent(STUDIO_EN.videos.empty.scheduledNoUpload);
    });

    it('with uploads on, both come back', async () => {
      mockFeatures = { bulkSchedule: true, upload: true };
      list.mockResolvedValue({ items: [], cursor: null });
      renderTab();
      expect(await screen.findByRole('link', { name: STUDIO_EN.upload })).toHaveAttribute('href', '/en/upload?channel=c1');
    });
  });

  it('marks private videos', async () => {
    renderTab();
    const rows = await screen.findAllByTestId('studio-video-row');
    expect(rows[1]).toHaveTextContent(STUDIO_EN.videos.badges.private);
    expect(rows[0]).not.toHaveTextContent(STUDIO_EN.videos.badges.private);
  });

  it('wraps and clamps a long title so the table cannot scroll sideways (#2260)', async () => {
    const long = 'Questions from our first tafsir circle and notes on the revised Friday timetable';
    const unspaced = 'Q'.repeat(200);
    list.mockResolvedValue({ items: [video('a', { title: long }), video('b', { title: unspaced })], cursor: null });
    renderTab();
    const titles = await screen.findAllByTestId('studio-video-title');
    expect(titles.map((title) => title.textContent)).toEqual([long, unspaced]);
    for (const title of titles) {
      expect(title).toHaveClass('own-dir', 'line-clamp-2', '[overflow-wrap:anywhere]');
      expect(title).not.toHaveClass('truncate');
      expect(title.parentElement).toHaveClass('min-w-0', 'flex-1');
    }
    expect(screen.getByRole('link', { name: long })).toHaveAttribute('href', '/en/studio/c1/content/videos/a/edit');
    expect(screen.getByTestId('studio-videos-table')).toHaveClass('w-full');
  });

  it('offers list and calendar only on Scheduled', async () => {
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    expect(screen.queryByTestId('view-switcher')).toBeNull();
  });

  it('shows the calendar when asked', async () => {
    setSearch('status=scheduled&view=calendar');
    renderTab();
    expect(await screen.findByTestId('calendar')).toBeInTheDocument();
    expect(list.mock.calls[0][1]).toMatchObject({ status: 'scheduled', limit: 100 });
  });

  it('opens the bulk edit panel from the one bulk bar with the selected videos', async () => {
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    fireEvent.click(screen.getAllByTestId('studio-video-select')[1]);
    fireEvent.click(within(screen.getByTestId('studio-bulk-bar')).getByTestId('studio-bulk-edit'));
    expect(await screen.findByTestId('bulk-edit-panel')).toHaveTextContent('b');
    const props = panel.mock.calls[panel.mock.calls.length - 1][0];
    expect(props.videos[0]).toMatchObject({ id: 'b', channelId: 'c1', channelName: { en: 'Noor', ar: 'نور' } });
    expect(props.playlists.list).toEqual([{ id: 'p1' }]);
    expect(screen.getAllByTestId('studio-bulk-bar')).toHaveLength(1);
  });

  it('selects every video matching the filter across pages, for Edit only beyond 50', async () => {
    counts.mockResolvedValue({ ...ZERO, published: 70 });
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => video(`v${from + i}`));
    list.mockImplementation((_c: string, params: { cursor?: string }) => Promise.resolve(
      params.cursor === 'p2' ? { items: page(30, 40), cursor: null } : { items: page(0, 30), cursor: 'p2' },
    ));
    renderTab();
    await screen.findAllByTestId('studio-video-row');
    fireEvent.click(screen.getByTestId('studio-select-all'));
    fireEvent.click(await screen.findByTestId('studio-select-all-matching'));
    await waitFor(() => expect(screen.getByTestId('studio-bulk-bar')).toHaveTextContent('70 selected'));
    expect(list).toHaveBeenLastCalledWith('c1', expect.objectContaining({ cursor: 'p2' }));
    expect(screen.getByTestId('studio-bulk-delete')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('studio-bulk-other-limit')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('studio-bulk-edit'));
    expect((await screen.findByTestId('bulk-edit-panel')).textContent?.split(',')).toHaveLength(70);
  });
});
