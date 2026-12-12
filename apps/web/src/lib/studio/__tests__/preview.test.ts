import { studioPreviewSources } from '../preview';

const bunny = { provider: 'bunny', src: 'https://example.b-cdn.net/bunny/playlist.m3u8', type: 'application/x-mpegURL' } as const;
const r2 = { provider: 'r2', src: 'https://media.example.net/priv/signed-token/video/rev/master.m3u8', type: 'application/x-mpegURL' } as const;

describe('studioPreviewSources', () => {
  it('preserves signed URLs and the playback API’s provider order', () => {
    expect(studioPreviewSources({ sources: [r2, bunny], playUrl: bunny.src })).toEqual([r2, bunny]);
  });

  it('uses playUrl from a legacy playback response without a source list', () => {
    expect(studioPreviewSources({ playUrl: bunny.src })).toEqual([bunny]);
  });

  it('keeps the preview unavailable when the API returns no playable source', () => {
    expect(studioPreviewSources({ sources: [], playUrl: bunny.src })).toEqual([]);
    expect(studioPreviewSources(null)).toEqual([]);
  });
});
