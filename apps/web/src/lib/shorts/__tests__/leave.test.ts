import { BACK_WAIT_MS, leavePlayer } from '../leave';

const back = jest.fn();
const home = jest.fn();
const at = (length: number, known?: { canGoBack: boolean; entries: number }) => {
  jest.spyOn(window.history, 'length', 'get').mockReturnValue(length);
  Object.defineProperty(window, 'navigation', { configurable: true, value: known && { canGoBack: known.canGoBack, entries: () => Array(known.entries) } });
};

describe("the Shorts player's Back", () => {
  beforeEach(() => { jest.clearAllMocks(); jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it.each([
    ['this site has a page before', 5, { canGoBack: true, entries: 5 }, 'back'],
    ['another site has the page before', 2, { canGoBack: false, entries: 1 }, 'back'],
    ['only pages ahead', 2, { canGoBack: false, entries: 2 }, 'home'],
    ['a new tab', 1, { canGoBack: false, entries: 1 }, 'home'],
    ['a new tab, in a browser that cannot tell', 1, undefined, 'home'],
  ] as const)('%s', (_what, length, known, to) => {
    at(length, known);
    leavePlayer(back, home);
    jest.advanceTimersByTime(BACK_WAIT_MS * 2);
    expect([back.mock.calls.length, home.mock.calls.length]).toEqual(to === 'back' ? [1, 0] : [0, 1]);
  });

  it('where the browser cannot tell: Home when going back did nothing, and only then', () => {
    at(2);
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
});
