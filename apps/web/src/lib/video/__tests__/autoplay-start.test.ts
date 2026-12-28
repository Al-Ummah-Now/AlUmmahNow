/** Autoplay starts though `loadstart` came before Video.js had set the source (lib/video/autoplay-start.ts) */
import { startWaitingAutoplay } from '../autoplay-start';

function fakePlayer(waitToPlay_: unknown) {
  const handlers = new Set<() => void>();
  return {
    waitToPlay_,
    play: jest.fn(() => Promise.resolve()),
    on: (_: string, fn: () => void) => { handlers.add(fn); },
    off: (_: string, fn: () => void) => { handlers.delete(fn); },
    setTimeout: (fn: () => void, ms: number) => window.setTimeout(fn, ms),
    loadstart: () => handlers.forEach((fn) => fn()),
  };
}

describe('startWaitingAutoplay', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('plays when the call to play still waits after loadstart', () => {
    const player = fakePlayer(() => undefined);
    startWaitingAutoplay(player);
    player.loadstart();
    expect(player.play).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(player.play).toHaveBeenCalledTimes(1);
  });

  it('plays nothing nobody asked to play, or that plays already', () => {
    const player = fakePlayer(null);
    startWaitingAutoplay(player);
    player.loadstart();
    jest.advanceTimersByTime(10);
    expect(player.play).not.toHaveBeenCalled();
  });

  it('leaves no unhandled rejection when the browser refuses', async () => {
    const player = fakePlayer(() => undefined);
    const refused = Promise.reject(new Error('NotAllowedError'));
    const caught = jest.spyOn(refused, 'catch');
    player.play.mockReturnValue(refused);
    startWaitingAutoplay(player);
    player.loadstart();
    jest.advanceTimersByTime(1);
    expect(caught).toHaveBeenCalled();
  });

  it('stops with the player', () => {
    const player = fakePlayer(() => undefined);
    startWaitingAutoplay(player)();
    player.loadstart();
    jest.advanceTimersByTime(10);
    expect(player.play).not.toHaveBeenCalled();
  });
});
