import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { STUDIO_EN } from '@al-ummah/shared-types';
import { markCancelledTraverse } from '@/hooks/useLeaveGuard';
import { StudioVideoEditor } from '../StudioVideoEditor';

const push = jest.fn();
const back = jest.fn();
const replace = jest.fn();

jest.mock('next/navigation', () => ({ useRouter: () => ({ push, back, replace, prefetch: jest.fn() }) }));
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ features: { upload: true } }) }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: { studio: mockStudio } }) }));
jest.mock('@/components/videoEdit/index', () => ({
  __esModule: true,
  default: ({ channelId, userId, onSave, onCancel, children }: { children: React.ReactNode; channelId: string; userId: string; onSave: (v: unknown) => void; onCancel: () => void }) => (
    <div>
      <span data-testid="edit-context">{`${channelId}/${userId}`}</span>
      <button onClick={() => onSave({ id: 'v1' })}>save</button>
      <button onClick={onCancel}>back</button>
      {children}
    </div>
  ),
}));
jest.mock('@/components/studio/social/ShareKit', () => ({
  ShareKit: ({ videoId }: { videoId: string }) => <span data-testid="share-kit">{videoId}</span>,
}));
jest.mock('@/components/studio/shorts/ShortSuggestionsDrawer', () => ({
  ShortSuggestionsDrawer: ({ videoId, canTranscribe, defaultOpen }: { videoId: string; canTranscribe: boolean; defaultOpen?: boolean }) => (
    <button data-testid="studio-suggest-shorts-button" data-transcribe={String(canTranscribe)} data-open={String(!!defaultOpen)}>{videoId}</button>
  ),
}));
jest.mock('@/components/SaveToPlaylist', () => ({
  __esModule: true,
  default: () => null,
}));

const mockStudio = STUDIO_EN;
const video = { id: 'v1', title: 'My video' } as never;
const LIST = '/en/studio/c1/content/videos';

function editor(canViewAnalytics = true) {
  const client = new QueryClient();
  return render(<QueryClientProvider client={client}><StudioVideoEditor locale="en" channelId="c1" userId="u1" video={video} previewSources={[]} titleStatus={undefined} canViewAnalytics={canViewAnalytics} /></QueryClientProvider>);
}

describe('StudioVideoEditor', () => {
  beforeEach(() => jest.clearAllMocks());

  it('edits as this channel', () => {
    editor();
    expect(screen.getByTestId('edit-context')).toHaveTextContent('c1/u1');
  });

  it('goes back to the list after saving and on cancel', () => {
    editor();
    fireEvent.click(screen.getByText('save'));
    expect(push).toHaveBeenCalledWith(LIST);
    push.mockClear();
    fireEvent.click(screen.getByText('back'));
    expect(push).toHaveBeenCalledWith(LIST);
  });

  it('offers the Analytics tab only with access to stats', () => {
    const { unmount } = editor();
    expect(screen.getByRole('link', { name: STUDIO_EN.editor.analytics })).toHaveAttribute('href', `${LIST}/v1/analytics`);
    unmount();
    editor(false);
    expect(screen.queryByRole('link', { name: STUDIO_EN.editor.analytics })).toBeNull();
  });

  it('goes back in history to the exact list it was opened from', () => {
    window.history.replaceState(null, '', '/en/studio/c1/content/videos/v1/edit');
    sessionStorage.setItem('studio:list-return', JSON.stringify({ channelId: 'c1', target: '/en/studio/c1/content/videos/v1/edit', url: `${LIST}?status=drafts&sort=views` }));
    editor();
    fireEvent.click(screen.getByText('back'));
    expect(back).toHaveBeenCalled();
    fireEvent.click(screen.getByText('save'));
    expect(back).toHaveBeenCalledTimes(2);
    expect(push).not.toHaveBeenCalled();
    sessionStorage.clear();
  });

  it('returns to the recorded history entry and falls back to the exact list URL', async () => {
    const traversal = jest.fn(() => ({ finished: Promise.reject(new Error('entry no longer exists')) }));
    Object.defineProperty(window, 'navigation', { configurable: true, value: { traverseTo: traversal } });
    try {
      window.history.replaceState(null, '', '/en/studio/c1/content/videos/v1/edit');
      const url = `${LIST}?status=drafts&sort=views`;
      sessionStorage.setItem('studio:list-return', JSON.stringify({
        channelId: 'c1', target: window.location.pathname, url, navigationKey: 'list-key',
      }));
      editor();
      fireEvent.click(screen.getByText('back'));
      expect(traversal).toHaveBeenCalledWith('list-key');
      await waitFor(() => expect(replace).toHaveBeenCalledWith(url));
    } finally {
      Reflect.deleteProperty(window, 'navigation');
      sessionStorage.clear();
    }
  });

  it('replaces directly with the list URL instead of calling traverseTo after a cancelled back traversal', () => {
    const traversal = jest.fn(() => ({ finished: Promise.resolve() }));
    Object.defineProperty(window, 'navigation', {
      configurable: true,
      value: { currentEntry: { key: 'editor-key' }, traverseTo: traversal },
    });
    try {
      window.history.replaceState(null, '', '/en/studio/c1/content/videos/v1/edit');
      const url = `${LIST}?status=drafts&sort=views`;
      sessionStorage.setItem('studio:list-return', JSON.stringify({
        channelId: 'c1', target: window.location.pathname, url, navigationKey: 'list-key',
      }));
      markCancelledTraverse('editor-key');
      editor();
      fireEvent.click(screen.getByText('back'));
      expect(traversal).not.toHaveBeenCalled();
      expect(replace).toHaveBeenCalledWith(url);
    } finally {
      Reflect.deleteProperty(window, 'navigation');
      sessionStorage.clear();
    }
  });
});

describe('StudioVideoEditor "Make a Short" link (wiki AUN-SHORTS-EXTRACT)', () => {
  const ready = { id: 'v1', title: 'My video', uploadStatus: 'ready', width: 1920, height: 1080, duration: 600 };
  const show = (canExtractShort: boolean, over: Record<string, unknown> = {}) => render(
    <QueryClientProvider client={new QueryClient()}>
      <StudioVideoEditor locale="en" channelId="c1" userId="u1" video={{ ...ready, ...over } as never} previewSources={[]} titleStatus={undefined} canViewAnalytics canExtractShort={canExtractShort} />
    </QueryClientProvider>,
  );

  it('links to the extractor when allowed and the video is ready', () => {
    show(true);
    expect(screen.getByTestId('studio-extract-short-link')).toHaveAttribute('href', `${LIST}/v1/extract-short`);
    expect(screen.getByTestId('studio-extract-short-link')).toHaveTextContent(STUDIO_EN.shorts.open);
  });

  it.each<[string, boolean, Record<string, unknown>]>([
    ['the switch is off or the role cannot', false, {}],
    ['the video is still processing', true, { uploadStatus: 'processing' }],
    ['the video is live', true, { isLive: true }],
    ['the video is already a Short', true, { format: 'short' }],
    ['the video is shorter than 5 s', true, { duration: 3 }],
  ])('renders nothing when %s', (_, allowed, over) => {
    show(allowed, over);
    expect(screen.queryByTestId('studio-extract-short-link')).toBeNull();
  });

  it('shows Suggest Shorts only when canSuggestShorts is true', () => {
    const client = new QueryClient();
    const { unmount } = editor();
    expect(screen.queryByTestId('studio-suggest-shorts-button')).toBeNull();
    unmount();
    render(<QueryClientProvider client={client}><StudioVideoEditor locale="en" channelId="c1" userId="u1" video={video} previewSources={[]} titleStatus={undefined} canViewAnalytics canSuggestShorts canTranscribe openSuggestShorts /></QueryClientProvider>);
    const button = screen.getByTestId('studio-suggest-shorts-button');
    expect(button).toHaveTextContent('v1');
    expect(button).toHaveAttribute('data-transcribe', 'true');
    expect(button).toHaveAttribute('data-open', 'true');
  });
});
