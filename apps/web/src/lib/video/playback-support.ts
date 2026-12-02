/**
 * Whether this browser can play our streams at all, and whether a player has a playback tech.
 *
 * Every source we serve (Bunny and R2) is HLS with H.264 video and AAC audio. Video.js plays it
 * through VHS where Media Source decodes H.264, else through the browser's own HLS. A browser
 * with neither (Chromium builds without the H.264 codec, Media Source turned off) makes Video.js
 * refuse the source with "No compatible source was found for this media." (code 4). It then
 * fires `ready` with no tech: every call that reaches the tech (volume, muted, play) throws
 * "Cannot read properties of undefined (reading 'setVolume')" (prod 2026-12-01).
 */

/** The codec string VHS itself asks Media Source about before it takes an HLS source */
const VHS_CODECS = 'video/mp4; codecs="avc1.4d400d,mp4a.40.2"';

export interface HlsSupport {
  /** Media Source exists */
  mediaSource: boolean;
  /** Media Source decodes H.264 + AAC (what VHS needs) */
  h264: boolean;
  /** The browser plays HLS itself (Safari, iOS, recent Chrome) */
  nativeHls: boolean;
}

type MediaSourceLike = { isTypeSupported?: (type: string) => boolean };

/** What this browser offers for our HLS streams (for the error report and the decision below). */
export function hlsSupport(
  win: { MediaSource?: MediaSourceLike; ManagedMediaSource?: MediaSourceLike; WebKitMediaSource?: MediaSourceLike } | undefined = typeof window === 'undefined' ? undefined : (window as never),
  video: { canPlayType(type: string): string } | null = typeof document === 'undefined' ? null : document.createElement('video'),
): HlsSupport {
  const ms = win?.MediaSource ?? win?.ManagedMediaSource ?? win?.WebKitMediaSource;
  let h264 = false;
  try {
    h264 = typeof ms?.isTypeSupported === 'function' && ms.isTypeSupported(VHS_CODECS);
  } catch {
    h264 = false;
  }
  let nativeHls = false;
  try {
    nativeHls = !!video && !!(video.canPlayType('application/vnd.apple.mpegurl') || video.canPlayType('application/x-mpegURL'));
  } catch {
    nativeHls = false;
  }
  return { mediaSource: !!ms, h264, nativeHls };
}

/** True when the browser can play an H.264 HLS stream (through Media Source or natively). */
export function canPlayOurHls(support: HlsSupport = hlsSupport()): boolean {
  return support.h264 || support.nativeHls;
}

/**
 * HLS MIME type this browser accepts: `application/x-mpegURL` for VHS (MSE) and browsers that
 * accept it, falling back to `application/vnd.apple.mpegurl` when a native-HLS browser only
 * recognizes that type.
 */
export function preferredHlsMimeType(
  win: Parameters<typeof hlsSupport>[0] = typeof window === 'undefined' ? undefined : (window as never),
  video: { canPlayType(type: string): string } | null = typeof document === 'undefined' ? null : document.createElement('video'),
): 'application/x-mpegURL' | 'application/vnd.apple.mpegurl' {
  const support = hlsSupport(win, video);
  if (!support.h264 && support.nativeHls && video) {
    try {
      if (!video.canPlayType('application/x-mpegURL') && video.canPlayType('application/vnd.apple.mpegurl')) {
        return 'application/vnd.apple.mpegurl';
      }
    } catch {
      // default below
    }
  }
  return 'application/x-mpegURL';
}

/**
 * True when Video.js loaded a playback tech. Without one (no source it could play), the
 * player is "ready" but volume, muted and play have nothing to act on.
 */
export function hasPlaybackTech(player: unknown): boolean {
  try {
    const p = player as { tech?: (safety: unknown) => unknown; tech_?: unknown };
    if (typeof p.tech === 'function') return !!p.tech({ IWillNotUseThisInPlugins: true });
    return !!p.tech_;
  } catch {
    return false;
  }
}

/**
 * Runs `fn` once the player has a tech: now when it has one, else at the next `loadstart`
 * (a tech fires it when a later source loads). Returns a function that cancels the wait.
 */
export function whenPlaybackTech(
  player: { one(event: string, fn: () => void): void; off(event: string, fn: () => void): void },
  fn: () => void,
): () => void {
  if (hasPlaybackTech(player)) {
    fn();
    return () => undefined;
  }
  const run = () => fn();
  player.one('loadstart', run);
  return () => player.off('loadstart', run);
}
