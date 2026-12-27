/** A small extra whose file cannot be loaded is left out; the page around it stays. */
import { Component, type ReactNode } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { PrayerReminderLoader } from '@/components/islamic/PrayerReminderLoader';
import { WatchMetaDetail } from '@/components/VideoDate';

const mockReport = jest.fn((..._args: unknown[]) => 'ref');
jest.mock('@/lib/errors/reporter', () => ({ reportError: (...args: unknown[]) => mockReport(...args) }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ lang: 'en', dir: 'ltr', t: {} }) }));
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: { prayerTimes: true } }) }));
const mockLost = () => { throw Object.assign(new Error('Loading chunk 6250 failed.'), { name: 'ChunkLoadError' }); };
jest.mock('@/components/islamic/PrayerReminder', () => mockLost());
jest.mock('@/components/islamic/HijriSecondaryDate', () => mockLost());

class ErrorScreen extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p>error screen</p> : this.props.children; }
}

it.each([
  ['PrayerReminder', <PrayerReminderLoader key="p" />],
  ['HijriSecondaryDate', <WatchMetaDetail key="h" video={{ publishedAt: '2026-12-12T12:00:00Z' }} views={5} lang="en" />],
])('the page stays when %s cannot be loaded, and the failure is reported', async (name, part) => {
  render(<ErrorScreen><p>the page</p>{part}</ErrorScreen>);
  await waitFor(() => expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ name: 'ChunkLoadError' }), { kind: 'chunk', extra: { optionalPart: name } }));
  expect(screen.getByText('the page')).toBeInTheDocument();
  expect(screen.queryByText('error screen')).not.toBeInTheDocument();
});
