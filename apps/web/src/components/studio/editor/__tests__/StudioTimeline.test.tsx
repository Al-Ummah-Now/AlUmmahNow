import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { makeStudioProject, STUDIO_AR, STUDIO_EN } from '@al-ummah/shared-types';
import { deserialize, serialize } from 'node:v8';
import { StudioTimeline } from '../StudioTimeline';

let mockLang: 'ar' | 'en' = 'en';
const mockList = jest.fn();
const mockSource = jest.fn();
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ lang: mockLang, t: { studio: mockLang === 'ar' ? STUDIO_AR : STUDIO_EN } }),
}));
jest.mock('@/lib/studio/content-client', () => ({ fetchContentPage: (...args: unknown[]) => mockList(...args) }));
jest.mock('@/lib/studio/project-client', () => ({ getTimelineSource: (...args: unknown[]) => mockSource(...args) }));

const makeProject = () => makeStudioProject('v1', 'Preview', 10000, { width: 1280, height: 720 }, 0);

const cloneDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'structuredClone');
beforeAll(() => {
  Object.defineProperty(globalThis, 'structuredClone', { configurable: true, value: (value: unknown) => deserialize(serialize(value)) });
});
afterAll(() => {
  if (cloneDescriptor) Object.defineProperty(globalThis, 'structuredClone', cloneDescriptor);
  else Reflect.deleteProperty(globalThis, 'structuredClone');
});

beforeEach(() => {
  mockLang = 'en';
  mockList.mockReset().mockResolvedValue({ items: [] });
  mockSource.mockReset();
});

test.each(['en', 'ar'] as const)('the %s timeline keeps the time axis left-to-right and protects the last clip', (lang) => {
  mockLang = lang;
  const copy = (lang === 'ar' ? STUDIO_AR : STUDIO_EN).timeline;
  const apply = jest.fn();
  render(<StudioTimeline channelId="c1" videoId="v1" videoTitle="Preview" project={makeProject()} playhead={0} locked={false} apply={apply} seek={jest.fn()} />);
  expect(screen.getByTestId('studio-time-axis')).toHaveAttribute('dir', 'ltr');
  expect(screen.getByRole('button', { name: copy.remove })).toBeDisabled();
  fireEvent.change(screen.getByLabelText(copy.cutStart), { target: { value: '0' } });
  fireEvent.change(screen.getByLabelText(copy.cutEnd), { target: { value: '10' } });
  expect(screen.getByRole('button', { name: copy.cut })).toBeDisabled();
  expect(apply).not.toHaveBeenCalled();
});

test('split rounds the playhead to milliseconds and selects the edit boundary', () => {
  const apply = jest.fn();
  const seek = jest.fn();
  render(<StudioTimeline channelId="c1" videoId="v1" videoTitle="Preview" project={makeProject()} playhead={1500.3} locked={false} apply={apply} seek={seek} />);
  fireEvent.click(screen.getByRole('button', { name: STUDIO_EN.timeline.split }));
  expect(apply.mock.calls[0][0].tracks[0].clips[0].outMs).toBe(1500);
  expect(seek).toHaveBeenCalledWith(1500);
});

test('appending a channel video refreshes the cached source and appends its actual duration', async () => {
  const project = makeProject();
  const stale = { ...project.sources[0], id: 'source-v2', path: 'aun:video:v2', durationMs: 8000 };
  project.sources.push(stale);
  mockList.mockResolvedValue({ items: [{ id: 'v2', title: 'Second video', studioStatus: 'published' }] });
  mockSource.mockResolvedValue({ source: { ...stale, durationMs: 2000 } });
  const apply = jest.fn();
  render(<StudioTimeline channelId="c1" videoId="v1" videoTitle="Preview" project={project} playhead={0} locked={false} apply={apply} seek={jest.fn()} />);
  await screen.findByRole('option', { name: 'Second video' });
  fireEvent.change(screen.getByLabelText(STUDIO_EN.timeline.source), { target: { value: 'v2' } });
  fireEvent.click(screen.getByRole('button', { name: STUDIO_EN.timeline.append }));
  await waitFor(() => expect(apply).toHaveBeenCalled());
  expect(mockSource).toHaveBeenCalledWith('c1', 'v1', 'v2', expect.any(AbortSignal));
  expect(apply.mock.calls[0][0].tracks[0].clips[1]).toMatchObject({ outMs: 2000, timelineStartMs: 10000 });
});
