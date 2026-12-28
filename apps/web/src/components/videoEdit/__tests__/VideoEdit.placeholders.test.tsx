import React from 'react';
import { render, screen } from '@testing-library/react';
import type { VideoObject } from '@/interfaces';

let mockLang: 'en' | 'ar' = 'en';
let mockFeatures: Record<string, boolean> = { offlineDownloads: false, aiCategorySuggest: false };

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => {
    const en = jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS;
    const ar = jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS;
    return { t: mockLang === 'ar' ? ar : en, lang: mockLang, isRTL: mockLang === 'ar' };
  },
}));

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/lib/api/translate-client', () => ({
  captionTitleStatus: jest.fn(),
  dismissCaptionTitle: jest.fn(async () => ({ ok: true, data: { dismissed: true } })),
  suggestCaptionTitle: jest.fn(),
}));

jest.mock('@/hooks/useFeatures', () => ({
  useFeatures: () => ({ ready: true, features: mockFeatures }),
}));

jest.mock('@/hooks/useCreatorAccess', () => ({
  useCreatorAccess: () => ({ status: 'ready', access: { termsAccepted: true } }),
}));

jest.mock('@/lib/api/tag-client', () => ({ getTagSuggestions: async () => [], getTagCounterparts: async () => [], getTagsFromVideo: async () => null }));
jest.mock('@/hooks/useCategorySuggestion', () => ({ useCategorySuggestion: () => ({ suggestion: null, loading: false }) }));
jest.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => ({ confirm: jest.fn(async () => true), dialog: null }) }));
jest.mock('@/components/videoPreview/index', () => ({ __esModule: true, default: () => <div data-testid="preview" /> }));
jest.mock('@/components/videoPreview/rtl/index', () => ({ __esModule: true, default: () => <div data-testid="preview-rtl" /> }));
jest.mock('../ThumbnailSelector', () => ({ __esModule: true, default: () => null }));
jest.mock('../audio/AudioTracksPanel', () => ({ __esModule: true, default: () => null }));
jest.mock('../SubtitleUploadSection', () => ({ __esModule: true, default: () => null }));
jest.mock('../ChapterEditor', () => ({ __esModule: true, default: () => null }));
jest.mock('../ChapterUpload', () => ({ __esModule: true, default: () => null }));
jest.mock('../ScheduleSection', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/videoFormat/VideoFormatChoice', () => ({
  VideoFormatChoice: () => null,
  formatChoiceOf: () => 'auto',
}));
jest.mock('@/lib/api/chapters', () => ({ getChapters: jest.fn(async () => ({ success: true })), updateChapters: jest.fn() }));
jest.mock('@/lib/api/kids-check-client', () => ({ getKidsCheck: jest.fn(async () => null) }));
jest.mock('@/lib/api/category-suggestion-client', () => ({ getCategorySuggestion: jest.fn(async () => null) }));

const mockUpdateVideo = jest.fn();
jest.mock('@/lib/api/videos', () => ({
  updateVideo: (...args: unknown[]) => mockUpdateVideo(...args),
}));

const mockGetChannelForOwner = jest.fn();
jest.mock('@/lib/api/channels', () => ({
  getChannelForOwner: (...args: unknown[]) => mockGetChannelForOwner(...args),
}));

import VideoEdit from '../index';

const baseVideo: VideoObject = {
  id: 'vid-1',
  title: 'Surah Al-Kahf',
  titleLocalized: { en: 'Surah Al-Kahf', ar: 'سورة الكهف' },
  description: 'Recitation',
  descriptionLocalized: { en: 'Recitation', ar: 'تلاوة' },
  thumbnailUrl: 'https://cdn.example/thumb.jpg',
  videoUrl: 'https://cdn.example/video.m3u8',
  userId: 'u-1',
  channel: 'ch-1',
  channelId: 'ch-1',
  channelName: 'Test Channel',
  channelAvatarUrl: '',
  dateCreated: '2026-11-23T00:00:00Z',
  dateModified: '2026-11-23T00:00:00Z',
  createdAt: '2026-11-23T00:00:00Z',
  views: 10,
  availableResolutions: ['480p'],
  isPublic: true,
  isLive: false,
  likesCount: 0,
  dislikesCount: 0,
  commentsCount: 0,
};

// #2581: each en/ar box asks in its own language, whatever language the page is in, so the Arabic
// title box never shows "Enter video title in Arabic" laid out right to left.
describe('VideoEdit title and description placeholders', () => {
  beforeEach(() => {
    mockFeatures = { offlineDownloads: false, aiCategorySuggest: false };
    mockGetChannelForOwner.mockReset();
    mockGetChannelForOwner.mockResolvedValue({ id: 'ch-1', name: 'Test Channel', defaultAllowDownloads: true });
  });
  afterEach(() => { mockLang = 'en'; });

  it.each(['en', 'ar'] as const)('each box asks in its own language (UI %s)', (lang) => {
    mockLang = lang;
    render(<VideoEdit video={baseVideo} userId="u-1" channelId="ch-1" />);
    expect(screen.getByTestId('video-edit-title-en')).toHaveAttribute('placeholder', 'Enter video title in English');
    expect(screen.getByTestId('video-edit-description-en')).toHaveAttribute('placeholder', 'Enter video description in English');
    expect(screen.getByTestId('video-edit-title-ar')).toHaveAttribute('placeholder', 'أدخل عنوان المرئي بالعربية');
    expect(screen.getByTestId('video-edit-description-ar')).toHaveAttribute('placeholder', 'أدخل وصف المرئي بالعربية');
    for (const id of ['video-edit-title-ar', 'video-edit-description-ar']) {
      expect(screen.getByTestId(id).getAttribute('placeholder')).not.toMatch(/[A-Za-z]/);
    }
  });
});
