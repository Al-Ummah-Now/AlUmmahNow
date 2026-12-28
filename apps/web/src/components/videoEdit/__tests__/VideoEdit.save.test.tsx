/**
 * The video edit page has one Save, at its end, and it stores open chapter edits too (owner 2026-12-20: a page ends at
 * its Save; the chapters card used to have its own "Save changes" with more sections below it).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { VideoObject } from '@/interfaces';

jest.mock('@/hooks/useLanguage', () => {
  const { getTranslations } = jest.requireActual('@/lib/i18n');
  return { useLanguage: () => ({ t: getTranslations('en'), lang: 'en', locale: 'en', isRTL: false }) };
});
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: {} }) }));
jest.mock('@/hooks/useCreatorAccess', () => ({ useCreatorAccess: () => ({ status: 'ready', access: { termsAccepted: true } }) }));
jest.mock('@/lib/api/tag-client', () => ({ getTagSuggestions: async () => [], getTagCounterparts: async () => [], getTagsFromVideo: async () => null }));
jest.mock('@/hooks/useCategorySuggestion', () => ({ useCategorySuggestion: () => ({ suggestion: null, loading: false }) }));
jest.mock('uuid', () => ({ v4: () => 'new-chapter' }));
jest.mock('@/hooks/useLeaveGuard', () => ({ useLeaveGuard: () => null }));
jest.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => ({ confirm: jest.fn(async () => true), dialog: null }) }));
jest.mock('@/components/VideoPlayer', () => ({ CustomVideoPlayer: () => null }));
jest.mock('@/components/videoPreview/index', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/videoPreview/rtl/index', () => ({ __esModule: true, default: () => null }));
jest.mock('../CaptionTitleSuggestion', () => ({ CaptionTitleSuggestion: ({ renderFields }: { renderFields: (s: null) => React.ReactNode }) => <>{renderFields(null)}</> }));
jest.mock('../ThumbnailSelector', () => ({ __esModule: true, default: () => null }));
jest.mock('../audio/AudioTracksPanel', () => ({ __esModule: true, default: () => null }));
jest.mock('../SubtitleUploadSection', () => ({ __esModule: true, default: () => null }));
jest.mock('../ChapterUpload', () => ({ __esModule: true, default: () => null }));
jest.mock('../ScheduleSection', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/videoFormat/VideoFormatChoice', () => ({ VideoFormatChoice: () => null, formatChoiceOf: () => 'auto' }));
jest.mock('@/lib/api/kids-check-client', () => ({ getKidsCheck: jest.fn(async () => null) }));
jest.mock('@/lib/api/category-suggestion-client', () => ({ getCategorySuggestion: jest.fn(async () => null) }));
let mockApproval = false;
jest.mock('@/lib/comments/approval-policy', () => ({ useCommentApproval: () => mockApproval }));
jest.mock('@/lib/api/channels', () => ({ getChannelForOwner: jest.fn(async () => null) }));

const mockUpdateVideo = jest.fn();
const mockUpdateChapters = jest.fn();
const mockGetChapters = jest.fn();
jest.mock('@/lib/api/videos', () => ({ updateVideo: (...args: unknown[]) => mockUpdateVideo(...args) }));
jest.mock('@/lib/api/chapters', () => ({ getChapters: () => mockGetChapters(), updateChapters: (...args: unknown[]) => mockUpdateChapters(...args) }));

import VideoEdit from '../index';

const video = {
  id: 'vid-1', title: 'Title', titleLocalized: { en: 'Title', ar: 'عنوان' }, description: 'About', descriptionLocalized: { en: 'About', ar: 'نبذة' },
  thumbnailUrl: 'https://cdn.example/t.jpg', videoUrl: 'https://cdn.example/v.m3u8', userId: 'u-1', channelId: 'ch-1', duration: 100, isPublic: true, views: 0,
} as unknown as VideoObject;
const CHAPTERS = [
  { id: 'a', startTime: 0, endTime: 50, title: 'Opening' },
  { id: 'b', startTime: 50, endTime: 100, title: 'Main' },
];

async function edit(props: { onSave?: () => void } = {}) {
  render(
    <VideoEdit video={video} userId="u-1" channelId="ch-1" studio={{ previewSources: [], titleStatus: undefined, playlistAction: null, onReviewChange: jest.fn() }} {...props}>
      <p>Analytics</p>
    </VideoEdit>,
  );
  fireEvent.click(await screen.findByTestId('chapter-edit-existing'));
  return screen.getAllByTestId('chapter-title') as HTMLInputElement[];
}
const save = () => screen.getByTestId('video-edit-save') as HTMLButtonElement;
const press = async () => act(async () => void fireEvent.click(save()));

describe('the video edit page has one Save, last', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Element.prototype.scrollIntoView = jest.fn();
    mockGetChapters.mockResolvedValue({ success: true, chapters: { chapters: CHAPTERS } });
    mockUpdateVideo.mockResolvedValue({ success: true, result: { video } });
    mockUpdateChapters.mockResolvedValue({ success: true });
  });

  it('has one Save with the chapters open, and every other section comes before it', async () => {
    await edit();
    expect(screen.getAllByRole('button', { name: /^save/i })).toEqual([save()]);
    const bar = screen.getByTestId('studio-edit-actions');
    expect(within(bar).getByTestId('video-edit-save')).toBe(save());
    for (const el of [...screen.getAllByTestId('chapter-row'), screen.getByText('Analytics')]) {
      expect(el.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(save()).toBeDisabled();
  });

  it('saves chapter edits alone, and stays on the page', async () => {
    const onSave = jest.fn();
    const [first] = await edit({ onSave });
    fireEvent.change(first!, { target: { value: 'Welcome' } });
    expect(screen.getByTestId('video-edit-unsaved')).toBeInTheDocument();
    await press();
    expect(mockUpdateChapters).toHaveBeenCalledWith('vid-1', [expect.objectContaining({ id: 'a', title: 'Welcome' }), expect.objectContaining({ id: 'b' })], 'manual');
    expect(mockUpdateVideo).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByTestId('chapter-row')).toBeNull();
    expect(screen.getByTestId('video-edit-success')).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('saves chapters and details together with one press', async () => {
    const [first] = await edit();
    fireEvent.change(first!, { target: { value: 'Welcome' } });
    fireEvent.change(screen.getByTestId('video-edit-title-en'), { target: { value: 'New title' } });
    await press();
    expect(mockUpdateChapters).toHaveBeenCalledTimes(1);
    expect(mockUpdateVideo.mock.calls[0][1]).toMatchObject({ titleLocalized: { en: 'New title', ar: 'عنوان' } });
  });

  it('a wrong chapter stops the Save and says why; nothing is sent', async () => {
    const [first] = await edit();
    fireEvent.change(first!, { target: { value: ' ' } });
    fireEvent.change(screen.getByTestId('video-edit-title-en'), { target: { value: 'New title' } });
    await press();
    expect(screen.getByTestId('chapter-error')).toBeInTheDocument();
    expect(mockUpdateChapters).not.toHaveBeenCalled();
    expect(mockUpdateVideo).not.toHaveBeenCalled();
  });

  it('a refused start time is not dropped silently', async () => {
    await edit();
    fireEvent.change(screen.getAllByTestId('chapter-start')[1]!, { target: { value: '0:05' } });
    expect(save()).toBeEnabled();
    await press();
    expect(screen.getByTestId('chapter-error')).toBeInTheDocument();
    expect(mockUpdateChapters).not.toHaveBeenCalled();
  });

  it('chapters that could not be saved keep the edits open and the details unsent', async () => {
    mockUpdateChapters.mockResolvedValue({ success: false, error: 'boom' });
    const [first] = await edit();
    fireEvent.change(first!, { target: { value: 'Welcome' } });
    fireEvent.change(screen.getByTestId('video-edit-title-en'), { target: { value: 'New title' } });
    await press();
    expect(screen.getByTestId('video-edit-error')).not.toHaveTextContent('boom');
    expect(screen.getAllByTestId('chapter-title')[0]).toHaveValue('Welcome');
    expect(mockUpdateVideo).not.toHaveBeenCalled();
    await waitFor(() => expect(save()).toBeEnabled());
  });

  it('Cancel drops the chapter edits only', async () => {
    const [first] = await edit();
    fireEvent.change(first!, { target: { value: 'Welcome' } });
    fireEvent.click(screen.getByTestId('chapter-cancel'));
    expect(screen.queryByTestId('chapter-row')).toBeNull();
    expect(save()).toBeDisabled();
    expect(mockUpdateChapters).not.toHaveBeenCalled();
  });

  it('while all comments need approval the channel sees and saves its OWN comment setting', async () => {
    mockApproval = true;
    try {
      await edit();
      expect(screen.getByTestId('comment-approval-note')).toHaveTextContent('Your own setting stays saved');
      expect(screen.getByTestId('video-edit-comments-on')).toBeChecked();
      expect(screen.getByTestId('video-edit-comments-held')).not.toBeChecked();
      fireEvent.change(screen.getByTestId('video-edit-title-en'), { target: { value: 'New title' } });
      await press();
      expect(mockUpdateVideo.mock.calls[0][1]).toMatchObject({ commentSettings: 'on' });
    } finally {
      mockApproval = false;
    }
  });
});
