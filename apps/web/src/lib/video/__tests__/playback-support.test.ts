/**
 * prod 2026-12-01 (/ar/video/:id, /ar/shorts/:id): "No compatible source was found for this media."
 * (code 4) and, at the same moment, "Cannot read properties of undefined (reading 'setVolume')"
 * from applySavedVolume ← initializeVolumeControls.
 *
 * jsdom is such a browser: no Media Source and no native HLS. A real Video.js player given our
 * HLS source loads no tech, sets code 4 and still fires `ready`; volume() then throws. These
 * tests run that real player.
 */
jest.mock('@/lib/logger-client', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import videojs from 'video.js';
import { logger } from '@/lib/logger-client';
import { canPlayOurHls, hasPlaybackTech, hlsSupport, preferredHlsMimeType, whenPlaybackTech } from '../playback-support';
import { applySavedVolume, initializeVolumeControls } from '../volume-control';
import type { ExtendedPlayer } from '../videojs';

type RealPlayer = ExtendedPlayer & { ready(fn: () => void): void; dispose(): void; error(): { code?: number; message?: string } | null };
const vjs = videojs as unknown as (el: Element, options: Record<string, unknown>) => RealPlayer;

const HLS_SOURCE = { src: 'https://media.example.net/pub/v/r/master.m3u8', type: 'application/x-mpegURL' };

async function techlessPlayer(): Promise<RealPlayer> {
  const el = document.createElement('video');
  document.body.appendChild(el);
  const player = vjs(el, { sources: [HLS_SOURCE] });
  await new Promise<void>((resolve) => player.ready(() => resolve()));
  // Video.js sets the error in a 0 ms timeout
  await new Promise((resolve) => setTimeout(resolve, 5));
  return player;
}

describe('a player whose browser cannot play our HLS', () => {
  let player: RealPlayer;
  beforeEach(async () => {
    jest.clearAllMocks();
    localStorage.clear();
    player = await techlessPlayer();
  });
  afterEach(() => player.dispose());

  it('is the production case: ready, no tech, code 4 "No compatible source", and volume() throws', () => {
    expect(hasPlaybackTech(player)).toBe(false);
    expect(player.error()).toMatchObject({ code: 4, message: 'No compatible source was found for this media.' });
    expect(() => player.volume(0.5)).toThrow("Cannot read properties of undefined (reading 'setVolume')");
  });

  it('volume set-up does not reach the missing tech and reports nothing', () => {
    expect(() => initializeVolumeControls(player, 'ar')()).not.toThrow();
    expect(() => applySavedVolume(player)).not.toThrow();
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('whenPlaybackTech', () => {
  function fakePlayer(tech: boolean) {
    const handlers = new Map<string, () => void>();
    return {
      tech: () => (tech ? {} : undefined),
      one: (e: string, fn: () => void) => handlers.set(e, fn),
      off: (e: string) => handlers.delete(e),
      fire: (e: string) => handlers.get(e)?.(),
      handlers,
    };
  }

  it('runs at once on a player with a tech', () => {
    const fn = jest.fn();
    whenPlaybackTech(fakePlayer(true), fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('waits for loadstart on a player without one, and the wait can be cancelled', () => {
    const p = fakePlayer(false);
    const fn = jest.fn();
    whenPlaybackTech(p, fn);
    expect(fn).not.toHaveBeenCalled();
    p.fire('loadstart');
    expect(fn).toHaveBeenCalledTimes(1);

    const q = fakePlayer(false);
    const cancel = whenPlaybackTech(q, fn);
    cancel();
    expect(q.handlers.size).toBe(0);
  });
});

describe('hlsSupport', () => {
  const video = (answer: string) => ({ canPlayType: (t: string) => (t.includes('mpegurl') || t.includes('mpegURL') ? answer : '') });

  it('Chrome with H.264 Media Source plays it', () => {
    const s = hlsSupport({ MediaSource: { isTypeSupported: () => true } }, video(''));
    expect(s).toEqual({ mediaSource: true, h264: true, nativeHls: false });
    expect(canPlayOurHls(s)).toBe(true);
  });

  it('Safari plays it natively', () => {
    expect(canPlayOurHls(hlsSupport({}, video('maybe')))).toBe(true);
  });

  it('a Chromium build without H.264 and without native HLS cannot', () => {
    const s = hlsSupport({ MediaSource: { isTypeSupported: () => false } }, video(''));
    expect(s).toEqual({ mediaSource: true, h264: false, nativeHls: false });
    expect(canPlayOurHls(s)).toBe(false);
  });

  it('picks application/vnd.apple.mpegurl when native HLS only accepts that MIME type', () => {
    const onlyApple = { canPlayType: (t: string) => (t === 'application/vnd.apple.mpegurl' ? 'maybe' : '') };
    expect(preferredHlsMimeType({}, onlyApple)).toBe('application/vnd.apple.mpegurl');
    expect(preferredHlsMimeType({ MediaSource: { isTypeSupported: () => true } }, onlyApple)).toBe('application/x-mpegURL');
    expect(preferredHlsMimeType({}, video('maybe'))).toBe('application/x-mpegURL');
  });
});
