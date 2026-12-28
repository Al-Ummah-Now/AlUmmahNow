/**
 * Every place that names a video's channel names the ones that collaborate on it too, in both languages, and
 * a video without any reads as before (AUN-958, R11).
 */
import React from 'react';
import { render } from '@testing-library/react';
import type { VideoCollaborator } from '@al-ummah/shared-types';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ lang: mockLang, isRTL: mockLang === 'ar', dir: 'ltr', t: mockLang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS }),
}));
jest.mock('@/components/VideoThumbnail', () => ({ __esModule: true, THUMBNAIL_16_9: {}, default: () => null }));
jest.mock('@/components/VideoThumbnail/FitImage', () => ({ FitImage: () => null }));
jest.mock('@/components/library/VideoCardMenu', () => ({ VideoCardMenu: () => null }));

import { toLiveStreamCardModel, type ApiLiveStream } from '@/components/ChannelSections/sectionData';
import { LibraryVideoTile } from '@/components/library/LibraryVideoTile';
import { LiveStreamCard } from '@/components/live-streaming/LiveStreamCard';
import { LiveStreamCardRTL } from '@/components/live-streaming/LiveStreamCard/rtl';
import RelatedVideo from '@/components/relatedVideo';
import RelatedVideoRTL from '@/components/relatedVideo/rtl';
import { SearchTranscriptMatches } from '@/components/search/SearchExperience/SearchTranscriptMatches';
import { VideoCardView } from '@/components/videoCard/VideoCardView';
import { ContinueCard, HistoryRow } from '@/components/watchHistory';
import { AR_TRANSLATIONS } from '@/lib/i18n/translations/ar';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { toChannelLiveStream } from '@/lib/live/channel-live';
import { parseOnAir } from '@/lib/live/on-air';
import { searchVideoToVideoObject } from '@/lib/search/mappers';
import { toVideoInfo } from '@/lib/video/related';

const guest = (id: string, name: string, ar: string): VideoCollaborator => ({ id, name, nameLocalized: { ar }, isVerified: false });
const TWO = [guest('b', 'Seerah', 'السيرة')];
const FOUR = [...TWO, guest('c', 'Fiqh', 'الفقه'), guest('d', 'Hadith', 'الحديث')];
const video = (collaborators?: VideoCollaborator[]) => ({
  id: 'v1', title: 'A talk', titleLocalized: { ar: 'حديث' }, channelId: 'a', channelName: 'Noor', channelNameLocalized: { ar: 'نور' }, thumbnailUrl: 'https://cdn/a.jpg',
  duration: 60, views: 3, dateCreated: '2026-12-01T00:00:00Z', dateModified: '2026-12-01T00:00:00Z', ...(collaborators ? { collaborators } : {}),
});
type Video = ReturnType<typeof video>;
const history = (v: Video) => ({ id: 'h', userId: 'u', videoId: v.id, videoTitle: v.title, videoDuration: 60, channelId: v.channelId, channelName: v.channelName, channelNameLocalized: v.channelNameLocalized, collaborators: v.collaborators, firstWatchedAt: v.dateCreated, lastWatchedAt: v.dateCreated, watchCount: 1, progress: 6, completed: false, percentageWatched: 10 });
const live = (v: Video): ApiLiveStream => ({ ...v, status: 'live' }) as never;
const Live = ({ stream }: { stream: ApiLiveStream }) => (mockLang === 'ar' ? <LiveStreamCardRTL stream={toLiveStreamCardModel(stream, '', 'ar')} /> : <LiveStreamCard stream={toLiveStreamCardModel(stream, '', 'en')} />);
const texts = () => (mockLang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS) as never;

const PLACES: Record<string, (v: Video) => React.ReactElement> = {
  'a card': (v) => <VideoCardView video={v as never} href="/x" locale={mockLang} />,
  'a search result': (v) => <VideoCardView video={searchVideoToVideoObject(v as never) as never} href="/x" locale={mockLang} />,
  'a related video': (v) => (mockLang === 'ar' ? <RelatedVideoRTL {...toVideoInfo(v as never)} /> : <RelatedVideo {...toVideoInfo(v as never)} />),
  'a library tile': (v) => <LibraryVideoTile video={v} />,
  'continue watching': (v) => <ContinueCard entry={history(v) as never} lang={mockLang} t={texts()} onRemove={jest.fn()} />,
  'a history row': (v) => <HistoryRow entry={history(v) as never} lang={mockLang} t={texts()} onRemove={jest.fn()} />,
  'a passage in search': (v) => <SearchTranscriptMatches matches={[{ videoId: v.id, startMs: 0, text: 'x', language: mockLang, video: v }] as never} query="x" />,
  'live now': (v) => <Live stream={parseOnAir({ result: { data: [live(v)] } })![0]} />,
  'the Live tab': (v) => <Live stream={toChannelLiveStream({ ...v, liveStream: { status: 'live' } } as never)} />,
};
/** What a screen reader gets: without the short form drawn only where two names don't fit */
const spoken = (node: React.ReactElement) => {
  const { container, unmount } = render(node);
  container.querySelectorAll('[aria-hidden=true]').forEach((el) => el.remove());
  const text = container.textContent!;
  const links = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  unmount();
  return { text, links };
};

describe.each(['en', 'ar'] as const)('%s', (lang) => {
  beforeEach(() => { mockLang = lang; });
  it.each(Object.keys(PLACES))('%s', (place) => {
    const show = PLACES[place];
    const [one, two, four] = [undefined, TWO, FOUR].map((list) => spoken(show(video(list))));
    expect(one.text).toContain(lang === 'ar' ? 'نور' : 'Noor');
    expect(one.text).not.toMatch(/Seerah|السيرة|more|أخرى/);
    expect(two.text).toContain(lang === 'ar' ? 'نور والسيرة' : 'Noor and Seerah');
    expect(four.text).toContain(lang === 'ar' ? 'نور و٣ قنوات أخرى' : 'Noor and 3 more');
    expect(two.links.filter((href) => href?.includes('/channels/'))).toEqual([]);
  });
});
