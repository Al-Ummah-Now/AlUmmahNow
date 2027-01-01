import { BACK_WAIT_MS, carryPagesBehind, leavePlayer, notePagesBehind } from '../leave';

const back = jest.fn();
const home = jest.fn();
const at = (length: number, known?: { canGoBack: boolean; entries: number }) => {
  jest.spyOn(window.history, 'length', 'get').mockReturnValue(length);
  Object.defineProperty(window, 'navigation', { configurable: true, value: known && { canGoBack: known.canGoBack, entries: () => Array(known.entries) } });
};

describe("the Shorts player's Back", () => {
  beforeEach(() => { window.history.replaceState(null, '', '/en/shorts/a'); jest.clearAllMocks(); jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it.each([
    ['this site has a page before', 5, { canGoBack: true, entries: 5 }, 'back'],
    ['only pages ahead', 2, { canGoBack: false, entries: 2 }, 'home'],
    ['a new tab', 1, { canGoBack: false, entries: 1 }, 'home'],
    ['a new tab, in a browser that cannot tell', 1, undefined, 'home'],
  ] as const)('%s', (_what, length, known, to) => {
    at(length, known);
    leavePlayer(back, home);
    jest.advanceTimersByTime(BACK_WAIT_MS * 2);
    expect([back.mock.calls.length, home.mock.calls.length]).toEqual(to === 'back' ? [1, 0] : [0, 1]);
  });

  it.each([
    ['the browser cannot tell', undefined],
    ['another site is behind or ahead', { canGoBack: false, entries: 1 }],
  ])('where %s: Home when going back did nothing, and only then', (_what, known) => {
    at(2, known);
    leavePlayer(back, home);
    expect(home).not.toHaveBeenCalled();
    jest.advanceTimersByTime(BACK_WAIT_MS);
    expect([back.mock.calls.length, home.mock.calls.length]).toEqual([1, 1]);
    for (const left of ['popstate', 'pagehide']) {
      home.mockClear();
      leavePlayer(back, home);
      window.dispatchEvent(new Event(left));
      jest.advanceTimersByTime(BACK_WAIT_MS * 2);
      expect(home).not.toHaveBeenCalled();
    }
  });

  const visit = (type: string, to = '/en/shorts/a') => { performance.getEntriesByType = jest.fn(() => [{ type, name: `https://x.test${to}?t=1` }]) as never; };
  const press = () => { leavePlayer(back, home); jest.advanceTimersByTime(BACK_WAIT_MS * 4); return [back.mock.calls.length, home.mock.calls.length]; };

  it.each([[3, [1, 0]], [1, [0, 1]]])('a Short the visit began at knows what is behind it, however slow that is or whatever comes after (%s pages)', (length, went) => {
    visit('navigate');
    at(length, { canGoBack: false, entries: 1 });
    notePagesBehind();
    // On to the next Short, which takes its place, then away to another site and back
    carryPagesBehind();
    window.history.replaceState({ next: true }, '', '/en/shorts/b');
    notePagesBehind();
    visit('back_forward', '/en/shorts/b');
    at(length + 1, { canGoBack: false, entries: 1 });
    notePagesBehind();
    expect(press()).toEqual(went);
  });

  it.each([['back_forward', '/en/shorts/a'], ['navigate', '/en']])('does not guess on a visit by %s that began at %s', (type, to) => {
    visit(type, to);
    at(3, { canGoBack: false, entries: 1 });
    notePagesBehind();
    expect(window.history.state?.aunShortsBehind).toBeUndefined();
    // Waits, then Home
    expect(press()).toEqual([1, 1]);
  });
});
