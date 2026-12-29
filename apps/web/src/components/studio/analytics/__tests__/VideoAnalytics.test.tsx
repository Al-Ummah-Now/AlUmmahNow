/** The analytics page of a video, and of another channel's video that shares its numbers (AUN-958). */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', locale: 'en', isRTL: false }),
}));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn() } }));
jest.mock('@/lib/api/studio-analytics', () => ({ getStudioVideoAnalytics: jest.fn(), getVideoRetention: jest.fn(), getCollaborationAnalytics: jest.fn() }));

import { getCollaborationAnalytics, getStudioVideoAnalytics, getVideoRetention } from '@/lib/api/studio-analytics';
import { VideoAnalytics } from '../VideoAnalytics';

const stats = { title: 'Opening night', views: 5000, likes: 1, comments: 2, watchTime: 90, avgViewDuration: 30, rangeViews: 12, rangeLikes: 1, rangeComments: 0, recentMetrics: [], traffic: { totalViews: 12, sources: { search: 12 }, externalHosts: [] }, totalsUpdatedAt: null };
const props = { locale: 'en', channelId: 'own', videoId: 'v1', title: 'Opening night', backHref: '/back', backLabel: 'Back' };

beforeEach(() => jest.clearAllMocks());

it('reads the video’s own numbers', async () => {
  jest.mocked(getStudioVideoAnalytics).mockResolvedValue(stats);
  jest.mocked(getVideoRetention).mockResolvedValue({ starts: 0, points: null });
  render(<VideoAnalytics {...props} />);
  expect(await screen.findByTestId('studio-traffic-search')).toBeInTheDocument();
  expect(getCollaborationAnalytics).not.toHaveBeenCalled();
});

it('reads a shared video through its collaboration only; all time starts when the video did', async () => {
  jest.mocked(getCollaborationAnalytics).mockResolvedValue({ stats: { ...stats, traffic: { ...stats.traffic, devices: { phone: 12 } } }, retention: { starts: 0, points: null }, duration: 61, created: '2026-02-03T00:00:00Z' });
  render(<VideoAnalytics {...props} collaborationId="c1" />);
  expect(await screen.findByTestId('studio-traffic-search')).toBeInTheDocument();
  expect(getCollaborationAnalytics).toHaveBeenCalledTimes(1);
  // Campaigns are not shared, so the note doesn't name them
  expect(screen.getByText(/device, country and interface language/)).toBeInTheDocument();
  expect(screen.queryByText(/utm_source/)).not.toBeInTheDocument();
  fireEvent.change(screen.getByTestId('studio-analytics-range'), { target: { value: 'all' } });
  await waitFor(() => expect(getCollaborationAnalytics).toHaveBeenCalledTimes(2));
  expect(jest.mocked(getCollaborationAnalytics).mock.lastCall![1].dateFrom).toMatch(/^2026-02-0[23]$/);
  await screen.findByTestId('studio-traffic-search');
  expect(getCollaborationAnalytics).toHaveBeenCalledTimes(2);
  expect(getStudioVideoAnalytics).not.toHaveBeenCalled();
  expect(getVideoRetention).not.toHaveBeenCalled();
});

it('says when the numbers can’t be read, and tries again', async () => {
  jest.mocked(getCollaborationAnalytics).mockResolvedValue(null);
  render(<VideoAnalytics {...props} collaborationId="c1" />);
  fireEvent.click(await screen.findByRole('button', { name: /again|retry/i }));
  await waitFor(() => expect(getCollaborationAnalytics).toHaveBeenCalledTimes(2));
});
