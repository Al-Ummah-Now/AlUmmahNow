import { fireEvent, render, screen } from '@testing-library/react';
import { deserialize, serialize } from 'node:v8';
import { makeStudioProject, STUDIO_EN } from '@al-ummah/shared-types';
import type { CustomVideoPlayerProps } from '@/components/VideoPlayer';
import type { VideoObject } from '@/interfaces';
import { loadProject } from '@/lib/studio/project-client';
import { StudioTitlesEditor } from '../StudioTitlesEditor';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ lang: 'en', t: { studio: STUDIO_EN, common: { loading: 'Loading' } } }),
}));
jest.mock('@/hooks/useLeaveGuard', () => ({ useLeaveGuard: () => null }));
jest.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => ({ dialog: null }) }));
jest.mock('@/lib/studio/content-client', () => ({ fetchContentPage: jest.fn(async () => ({ items: [] })) }));
jest.mock('@/lib/studio/project-client', () => ({ loadProject: jest.fn() }));
jest.mock('@/lib/studio/brand-client', () => ({
  getBrandKit: jest.fn(async () => ({ kit: { watermark: 'none' }, canEdit: true })),
}));
jest.mock('@/components/VideoPlayer', () => ({
  CustomVideoPlayer: ({ startTime, enableWatchProgress }: CustomVideoPlayerProps) => (
    <div data-testid="preview-player" data-start={startTime} data-watch-progress={enableWatchProgress} />
  ),
}));

const cloneDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'structuredClone');
beforeAll(() => {
  Object.defineProperty(globalThis, 'structuredClone', { configurable: true, value: (value: unknown) => deserialize(serialize(value)) });
});
afterAll(() => {
  if (cloneDescriptor) Object.defineProperty(globalThis, 'structuredClone', cloneDescriptor);
  else Reflect.deleteProperty(globalThis, 'structuredClone');
});

test('the preview holds the last clip after trimming past the playhead and redoing that trim', async () => {
  jest.mocked(loadProject).mockResolvedValue({
    revision: null, project: makeStudioProject('v1', 'Preview', 10000, { width: 1280, height: 720 }, 0),
  });
  const video = { id: 'v1', title: 'Preview', videoUrl: '/source.mp4' } as VideoObject;
  render(<StudioTitlesEditor channelId="c1" locale="en" video={video} canPublish={false} />);
  const player = await screen.findByTestId('preview-player');
  expect(player).toHaveAttribute('data-start', '0');
  expect(player).toHaveAttribute('data-watch-progress', 'false');

  const playhead = screen.getByLabelText(STUDIO_EN.titles.usePlayhead);
  fireEvent.change(playhead, { target: { value: '9000' } });
  const out = screen.getByLabelText(STUDIO_EN.timeline.out);
  fireEvent.change(out, { target: { value: '5' } });
  fireEvent.submit(out.closest('form')!);
  expect(playhead).toHaveValue('5000');
  expect(screen.getByTestId('preview-player')).toHaveAttribute('data-start', '4.999');

  fireEvent.click(screen.getByRole('button', { name: STUDIO_EN.titles.undo }));
  expect(playhead).toHaveValue('5000');
  expect(screen.getByTestId('preview-player')).toHaveAttribute('data-start', '5');
  fireEvent.click(screen.getByRole('button', { name: STUDIO_EN.titles.redo }));
  expect(playhead).toHaveValue('5000');
  expect(screen.getByTestId('preview-player')).toHaveAttribute('data-start', '4.999');
});
