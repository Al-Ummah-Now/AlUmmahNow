/** @jest-environment node */
/**
 * The server's bundles hold a stand-in for Video.js: pages with a player must render on the server without touching
 * it, and the browser's build must keep the real library.
 */
import path from 'node:path';
import { renderToString } from 'react-dom/server';

// next.config.ts starts Cloudflare's local platform for `next dev`; not wanted here
jest.mock('@opennextjs/cloudflare', () => ({ initOpenNextCloudflareForDev: () => undefined }));
jest.mock('video.js', () => ({ __esModule: true, ...jest.requireActual('../video-js.server') }));

describe('Video.js on the server', () => {
  it('only the server build gets the stand-in', async () => {
    const { default: config } = (await import('../../../../next.config')) as unknown as { default: { webpack(c: object, o: { isServer: boolean }): { resolve: { alias: Record<string, string> } } } };
    const alias = (isServer: boolean) => config.webpack({}, { isServer }).resolve.alias['video.js$'];
    expect(alias(true)).toBe(path.join(process.cwd(), 'src/lib/video/video-js.server.ts'));
    expect(alias(false)).toBeUndefined();
  });

  it('says what is wrong when the server uses it', async () => {
    const { default: videojs } = (await import('video.js')) as unknown as { default: ((el: string) => void) & { getComponent(n: string): void } };
    expect(() => videojs('player')).toThrow(/browser only/);
    expect(() => videojs.getComponent('Button')).toThrow(/browser only/);
  });

  it('the players load and render on the server without it', async () => {
    const { default: CustomVideoPlayer } = await import('@/components/VideoPlayer/CustomVideoPlayer');
    await import('@/components/live/LivePlayer');
    await import('@/lib/video/videojs-setup');
    const html = renderToString(<CustomVideoPlayer videoId="v1" sources={[{ src: 'https://media.example.com/a/playlist.m3u8', type: 'application/x-mpegURL' }]} title="A talk" />);
    expect(html).toContain('<video');
  });
});
