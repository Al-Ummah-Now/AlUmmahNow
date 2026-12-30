/** The Collaborators field is saved by the edit page's one Save, and a channel that can't be invited does not stop the rest. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NO_FEATURES } from '@al-ummah/shared-types';
import type { VideoObject } from '@/interfaces';

jest.mock('@/hooks/useLanguage', () => {
  const { getTranslations } = jest.requireActual('@/lib/i18n');
  return { useLanguage: () => ({ t: getTranslations('en'), lang: 'en', locale: 'en', isRTL: false }) };
});
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
let mockOn = true;
let mockReady = true;
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: mockReady, features: { collaborations: mockOn } }) }));
jest.mock('@/hooks/useCreatorAccess', () => ({ useCreatorAccess: () => ({ status: 'ready', access: { termsAccepted: true } }) }));
jest.mock('@/lib/api/tag-client', () => ({ getTagSuggestions: async () => [], getTagCounterparts: async () => [], getTagsFromVideo: async () => null }));
jest.mock('@/hooks/useCategorySuggestion', () => ({ useCategorySuggestion: () => ({ suggestion: null, loading: false }) }));
jest.mock('uuid', () => ({ v4: () => 'new' }));
jest.mock('@/hooks/useLeaveGuard', () => ({ useLeaveGuard: () => null }));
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
jest.mock('@/lib/comments/approval-policy', () => ({ useCommentApproval: () => false }));
jest.mock('@/lib/api/channels', () => ({ getChannelForOwner: jest.fn(async () => null) }));
const mockUpdateVideo = jest.fn();
jest.mock('@/lib/api/videos', () => ({ updateVideo: (...args: unknown[]) => mockUpdateVideo(...args) }));
jest.mock('@/lib/api/chapters', () => ({ getChapters: async () => null, updateChapters: jest.fn() }));
const mockGet = jest.fn();
const mockSave = jest.fn();
jest.mock('@/lib/collaborations/api', () => ({ ...jest.requireActual('@/lib/collaborations/api'), getItemCollaborators: (...a: unknown[]) => mockGet(...a), saveItemCollaborators: (...a: unknown[]) => mockSave(...a) }));

import { CollaborationError } from '@/lib/collaborations/api';
import VideoEdit from '../index';

const video = { id: 'vid-1', title: 'Title', titleLocalized: { en: 'Title', ar: 'عنوان' }, thumbnailUrl: 'https://cdn.example/t.jpg', videoUrl: '', userId: 'u-1', channelId: 'ch-1', duration: 100, isPublic: true, views: 0 } as unknown as VideoObject;
const list = (state: string, refused: object[] = []) => ({ revision: 'r1', limit: 10, collaborators: [{ id: 'col', channel: { id: 'b', name: 'B' }, state, analytics: false }], refused });
const save = () => screen.getByTestId('video-edit-save') as HTMLButtonElement;
const press = async () => act(async () => void fireEvent.click(save()));
const open = (studio = true) => render(<VideoEdit video={video} userId="u-1" channelId="ch-1" {...(studio ? { studio: { previewSources: [], titleStatus: undefined, playlistAction: null, onReviewChange: jest.fn() } } : {})} />);

beforeEach(() => {
  jest.clearAllMocks();
  mockOn = true;
  mockReady = true;
  Element.prototype.scrollIntoView = jest.fn();
  mockGet.mockResolvedValue(list('expired'));
});

it('sends nothing before Save, then the list alone, and stays on the page', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Invite again' }));
  expect(mockSave).not.toHaveBeenCalled();
  mockSave.mockResolvedValue(list('waiting'));
  await press();
  expect(mockSave).toHaveBeenCalledWith('ch-1', { id: 'vid-1', kind: 'video' }, { revision: 'r1', collaborators: [{ channelId: 'b', analytics: false }] });
  expect(mockUpdateVideo).not.toHaveBeenCalled();
  await waitFor(() => expect(save()).toBeDisabled());
  expect(screen.getByTestId('collab-state')).toHaveAttribute('data-state', 'waiting');
});

it('marks a channel that can’t be invited and says so', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Invite again' }));
  mockSave.mockResolvedValue(list('expired', [{ channelId: 'b', code: 'cannot_invite' }]));
  await press();
  expect(screen.getByTestId('video-edit-error')).toHaveTextContent('can’t be invited');
  expect(screen.getAllByTestId('collab-state').map((one) => one.dataset.state)).toEqual(['refused']);
});

it('gives the API’s reason when the list was not saved', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Invite again' }));
  mockSave.mockRejectedValue(new CollaborationError(409, 'channel_moving'));
  await press();
  expect(screen.getByTestId('video-edit-error')).toHaveTextContent('This channel is being moved to a new owner.');
  expect(save()).toBeEnabled();
});

it('is not there, and asks nothing, while the feature is off or outside Studio', async () => {
  open(false);
  mockOn = false;
  open();
  await act(async () => undefined);
  expect(screen.queryByTestId('collaborators-field')).toBeNull();
  expect(mockGet).not.toHaveBeenCalled();
});

it('shows the list read with the page at once, before the browser knows the features, and asks for it no second time', async () => {
  mockReady = false;
  mockOn = false;
  render(<VideoEdit video={video} userId="u-1" channelId="ch-1" studio={{ previewSources: [], titleStatus: undefined, playlistAction: null, onReviewChange: jest.fn(), features: { ...NO_FEATURES, collaborations: true }, firstData: { collaborators: list('accepted') as never } }} />);
  expect(screen.getByTestId('collab-state')).toHaveAttribute('data-state', 'accepted');
  await act(async () => undefined);
  expect(mockGet).not.toHaveBeenCalled();
});
