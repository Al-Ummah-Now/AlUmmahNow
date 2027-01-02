/** The ad on Home and on the video page: when it is asked for, what it shows, and how it goes (docs/features/ads.md). */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AdItem } from '@al-ummah/shared-types';
import { forgetHiddenAds, readHiddenAds } from '@/lib/ads/hidden';

let features: { ready: boolean; features: { ads: boolean } };
let lang = 'en';
let inside = false;
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => features }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ lang, isRTL: lang === 'ar', t: {} }) }));
jest.mock('@/lib/ads/inside-app', () => ({ isInsideApp: () => inside }));
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const ensureHuman = jest.fn();
jest.mock('@/hooks/useHumanCheck', () => ({ useHumanCheck: () => ({ ensureHuman }) }));

import { ADS_TIMEOUT_MS } from '@/lib/ads/fetch';
import { HomeAd, useWatchAd, WatchAd } from '../AdSlot';

const ad = (n: number): AdItem => ({
  id: `adc_${String(n).padStart(32, '0')}`,
  sponsor: { name: `Dalw Water ${n}`, kind: 'sponsor' },
  paidBy: null,
  headline: `Dalw Water ${n}`,
  body: null,
  image: { url: 'https://images.test/ads/well.jpg', alt: `Dalw Water ${n}` },
  link: { url: 'https://dalw.example/wells', domain: 'dalw.example' },
  weight: 1,
  startsAt: '2020-01-01T05:00:00.000Z',
  endsAt: '2099-01-01T05:00:00.000Z',
});
const serve = (ads: AdItem[]) => {
  global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true, version: 1, ads }) });
};
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 350)); });

function Watch({ video }: { video: { id: string; adsAllowed?: boolean } | null }) {
  const page = useWatchAd(video);
  return video && <WatchAd page={page} videoId={video.id} />;
}

beforeEach(() => {
  features = { ready: true, features: { ads: true } };
  lang = 'en';
  inside = false;
  forgetHiddenAds();
  serve([ad(1)]);
});

describe('the card', () => {
  it('is a named region: label, name, picture, and its one link is the name', async () => {
    render(<HomeAd />);
    const card = await screen.findByRole('complementary', { name: 'Ad from Dalw Water 1' });
    expect(card.textContent).toMatch(/^AdDalw Water 1 \(opens in a new tab\)/);
    expect(card.querySelector('img')).toHaveAttribute('src', 'https://images.test/ads/well.jpg');
    expect(screen.queryByRole('img')).toBeNull();
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', 'https://dalw.example/wells');
    expect(links[0]).toHaveAttribute('target', '_blank');
    expect(links[0]).toHaveAttribute('rel', 'sponsored noopener noreferrer');
    expect(document.body).toHaveFocus();
  });

  describe('a video', () => {
    const RealObserver = global.IntersectionObserver;
    const realMatch = window.matchMedia;
    let see: ((ratio: number) => void) | null;
    let play: jest.SpyInstance;
    let pause: jest.SpyInstance;
    const draw = async (still = false) => {
      see = null;
      global.IntersectionObserver = class {
        constructor(private run: IntersectionObserverCallback) {}
        observe(el: Element) { if (el.matches('video')) see = (ratio) => this.run([{ isIntersecting: ratio > 0, intersectionRatio: ratio } as IntersectionObserverEntry], this as never); }
        disconnect() {}
        unobserve() {}
      } as never;
      window.matchMedia = ((query: string) => ({ matches: still && query.includes('reduced-motion'), addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
      serve([{ ...ad(1), video: 'https://images.test/ads/well.mp4' }]);
      render(<HomeAd />);
      return (await screen.findByTestId('ad-video')) as HTMLVideoElement;
    };
    beforeEach(() => {
      play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
      pause = jest.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    });
    afterEach(() => {
      global.IntersectionObserver = RealObserver;
      window.matchMedia = realMatch;
      play.mockRestore();
      pause.mockRestore();
    });

    it('plays once, without sound, only while half of it is in view', async () => {
      const video = await draw();
      expect([video.muted, video.loop, video.preload, video.poster]).toEqual([true, false, 'none', 'https://images.test/ads/well.jpg']);
      expect(play).not.toHaveBeenCalled();
      see!(0.6);
      expect(play).toHaveBeenCalledTimes(1);
      see!(0.2);
      expect(pause).toHaveBeenCalledTimes(1);
      Object.defineProperty(video, 'ended', { value: true });
      see!(1);
      expect(play).toHaveBeenCalledTimes(1);
    });

    it('is its still for who asked for less motion', async () => {
      await draw(true);
      expect(see).toBeNull();
      expect(play).not.toHaveBeenCalled();
    });
  });

  it('About this ad opens from the menu', async () => {
    render(<HomeAd />);
    fireEvent.click(await screen.findByTestId('ad-menu'));
    fireEvent.click(screen.getByTestId('ad-about'));
    expect(await screen.findByRole('dialog', { name: 'About this ad' })).toHaveTextContent('Everyone sees the same ads.');
  });

  it('Hide takes it away, keeps its id on the device and sends nothing', async () => {
    render(<HomeAd />);
    fireEvent.click(await screen.findByTestId('ad-menu'));
    fireEvent.click(screen.getByTestId('ad-hide'));
    await waitFor(() => expect(screen.queryByTestId('ad-card')).toBeNull());
    expect(screen.getByTestId('home-ad')).not.toBeVisible();
    expect(readHiddenAds()).toEqual([ad(1).id]);
    await settle();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('Report this ad sends the ad and its place, and then offers to hide it', async () => {
    render(<HomeAd />);
    fireEvent.click(await screen.findByTestId('ad-menu'));
    fireEvent.click(screen.getByTestId('ad-report'));
    const dialog = await screen.findByRole('dialog', { name: 'Report this ad' });
    fireEvent.click(await within(dialog).findByLabelText('Misleading or a scam'));
    (global.fetch as jest.Mock).mockResolvedValue({ status: 201 });
    fireEvent.click(within(dialog).getByTestId('ad-report-send'));
    expect(await within(dialog).findByTestId('ad-report-sent')).toHaveTextContent('Report sent.');
    const [url, init] = (global.fetch as jest.Mock).mock.calls.at(-1);
    expect([url, JSON.parse(init.body)]).toEqual(['/api/report', { entityType: 'ad', entityId: ad(1).id, reason: 'misleading', details: '', surface: 'home', website: '' }]);
    fireEvent.click(within(dialog).getByTestId('ad-report-hide'));
    await waitFor(() => expect(screen.queryByTestId('ad-card')).toBeNull());
    expect(readHiddenAds()).toEqual([ad(1).id]);
  });

  describe('the report dialog', () => {
    const openReport = async (slot: React.ReactNode = <HomeAd />) => {
      render(<>{slot}</>);
      fireEvent.click(await screen.findByTestId('ad-menu'));
      fireEvent.click(screen.getByTestId('ad-report'));
      fireEvent.click(await screen.findByTestId('ad-report-misleading'));
      return screen.getByTestId('ad-report-dialog');
    };
    const send = () => fireEvent.click(screen.getByTestId('ad-report-send'));
    const waiting = () => {
      let answer: (response: unknown) => void = () => undefined;
      (global.fetch as jest.Mock).mockImplementation(() => new Promise((done) => { answer = done; }));
      return (response: unknown) => act(async () => answer(response));
    };

    it('opens from "About this ad" too', async () => {
      render(<HomeAd />);
      fireEvent.click(await screen.findByTestId('ad-menu'));
      fireEvent.click(screen.getByTestId('ad-about'));
      fireEvent.click(await screen.findByTestId('ad-about-report'));
      expect(await screen.findByTestId('ad-report-form')).toBeInTheDocument();
      expect(screen.queryByTestId('ad-about-dialog')).toBeNull();
    });

    it('on a video it says so', async () => {
      await openReport(<Watch video={{ id: 'v1', adsAllowed: true }} />);
      (global.fetch as jest.Mock).mockResolvedValue({ status: 201 });
      send();
      await screen.findByTestId('ad-report-sent');
      expect(JSON.parse((global.fetch as jest.Mock).mock.calls.at(-1)[1].body).surface).toBe('watch');
    });

    it('stays open until the answer is there, and keeps the focus when it was refused', async () => {
      const dialog = await openReport();
      const answer = waiting();
      screen.getByTestId('ad-report-send').focus();
      send();
      fireEvent.keyDown(dialog, { key: 'Escape' });
      fireEvent.click(screen.getByTestId('ad-report-cancel'));
      fireEvent.click(within(dialog).getByText('Close'));
      expect(screen.getByTestId('ad-report-dialog')).toBeInTheDocument();
      await answer({ status: 503, json: async () => ({}) });
      expect(screen.getByRole('alert')).toHaveTextContent('can’t be sent right now');
      expect(screen.getByTestId('ad-report-send')).toHaveFocus();
      fireEvent.keyDown(dialog, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('ad-report-dialog')).toBeNull());
    });

    it('closed while a person is asked to confirm that they are one: nothing more is sent, and it opens again', async () => {
      let confirmed: (result: { ok: true; token: string }) => void = () => undefined;
      ensureHuman.mockReturnValueOnce(new Promise((done) => { confirmed = done; }));
      const dialog = await openReport();
      (global.fetch as jest.Mock).mockClear();
      (global.fetch as jest.Mock).mockResolvedValue({ status: 403, json: async () => ({ error: 'human_check_required', siteKey: 'site' }) });
      send();
      await waitFor(() => expect(ensureHuman).toHaveBeenCalled());
      fireEvent.keyDown(dialog, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('ad-report-dialog')).toBeNull());
      await act(async () => confirmed({ ok: true, token: 'tok' }));
      await settle();
      for (const [, init] of (global.fetch as jest.Mock).mock.calls.slice(1)) expect((init as RequestInit).signal!.aborted).toBe(true);
      fireEvent.click(screen.getByTestId('ad-menu'));
      fireEvent.click(screen.getByTestId('ad-report'));
      fireEvent.keyDown(await screen.findByTestId('ad-report-dialog'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('ad-report-dialog')).toBeNull());
    });
  });

  it('a hidden ad is not picked again', async () => {
    localStorage.setItem('aun:hidden-ads:v1', JSON.stringify([ad(1).id]));
    serve([ad(1), ad(2)]);
    render(<HomeAd />);
    expect(await screen.findByText('Dalw Water 2')).toBeInTheDocument();
  });

  it('asks in the language of the page', async () => {
    lang = 'ar';
    render(<HomeAd />);
    expect(await screen.findByRole('complementary', { name: 'إعلان من Dalw Water 1' })).toBeInTheDocument();
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toContain('lang=ar');
  });
});

describe('no ad, and nothing asked', () => {
  it.each([
    ['the features are not known yet', () => { features = { ready: false, features: { ads: false } }; }],
    ['this person gets none (a paying member, or the switch)', () => { features = { ready: true, features: { ads: false } }; }],
    ['the website is open inside one of our apps', () => { inside = true; }],
  ])('%s', async (_name, arrange) => {
    arrange();
    render(<><HomeAd /><Watch video={{ id: 'v1', adsAllowed: true }} /></>);
    await settle();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(screen.getByTestId('home-ad')).not.toBeVisible();
    expect(screen.getByTestId('watch-ad')).not.toBeVisible();
  });

  it('a device without a connection', async () => {
    const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    render(<HomeAd />);
    await settle();
    expect(global.fetch).not.toHaveBeenCalled();
    online.mockRestore();
  });

  it.each([[{ id: 'v1' }], [{ id: 'v1', adsAllowed: false }], [null]])('a video that may not have one: %j', async (video) => {
    render(<Watch video={video} />);
    await settle();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('an ad that had to wait', () => {
  const START = Date.parse('2027-01-10T12:00:00Z');
  const MINUTE = 60_000;
  let now: number;
  let clock: jest.SpyInstance;
  let top: number;
  const nativeRect = Element.prototype.getBoundingClientRect;
  const ending = (n: number, minutes: number): AdItem => ({ ...ad(n), endsAt: new Date(START + minutes * MINUTE).toISOString() });
  /** The person scrolls the card's place out of view */
  const scrollPast = () => act(async () => {
    top = 5000;
    window.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 250));
  });

  beforeEach(() => {
    now = START;
    clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    top = 100;
    Element.prototype.getBoundingClientRect = () => ({ top, bottom: top, height: 0, width: 0, left: 0, right: 0, x: 0, y: top, toJSON: () => ({}) });
  });
  afterEach(() => {
    clock.mockRestore();
    Element.prototype.getBoundingClientRect = nativeRect;
  });

  it('comes once its place is out of view', async () => {
    render(<HomeAd />);
    await settle();
    expect(screen.queryByTestId('ad-card')).toBeNull();
    now += 4 * MINUTE;
    await scrollPast();
    expect(screen.getByText('Dalw Water 1')).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['it ended meanwhile', 3, 4],
    ['the answer is older than 5 minutes', 60, 6],
  ])('is not drawn when %s: the page asks again', async (_name, endsAfter, waited) => {
    serve([ending(1, endsAfter)]);
    const drawn: string[] = [];
    const seen = new MutationObserver(() => { if (document.body.textContent?.includes('Dalw Water 1')) drawn.push('1'); });
    seen.observe(document.body, { childList: true, subtree: true });
    render(<HomeAd />);
    await settle();
    serve([ad(2)]);
    now += waited * MINUTE;
    await scrollPast();
    expect(await screen.findByText('Dalw Water 2')).toBeInTheDocument();
    seen.disconnect();
    expect(drawn).toEqual([]);
  });

  it('none when there is no other', async () => {
    serve([ending(1, 3)]);
    render(<HomeAd />);
    await settle();
    now += 4 * MINUTE;
    await scrollPast();
    await settle();
    expect(screen.queryByTestId('ad-card')).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('on a video: turned off and on again, an old answer is not used', async () => {
    const { rerender } = render(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    await screen.findByText('Dalw Water 1');
    features = { ready: true, features: { ads: false } };
    rerender(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    expect(screen.queryByTestId('ad-card')).toBeNull();
    serve([ad(2)]);
    now += 6 * MINUTE;
    features = { ready: true, features: { ads: true } };
    rerender(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    await scrollPast();
    expect(await screen.findByText('Dalw Water 2')).toBeInTheDocument();
    expect(screen.queryByText('Dalw Water 1')).toBeNull();
  });

  it('one that is already on the page stays', async () => {
    serve([ending(1, 3)]);
    const { rerender } = render(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    await screen.findByText('Dalw Water 1');
    now += 30 * MINUTE;
    rerender(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    await settle();
    expect(screen.getByText('Dalw Water 1')).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('when it asks', () => {
  it('only after the page has loaded', async () => {
    const state = jest.spyOn(document, 'readyState', 'get').mockReturnValue('interactive');
    render(<HomeAd />);
    await settle();
    expect(global.fetch).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new Event('load')); });
    expect(await screen.findByTestId('ad-card')).toBeInTheDocument();
    state.mockRestore();
  });

  it('an answer that is too slow is no ad', async () => {
    jest.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      global.fetch = jest.fn((_url, init) => new Promise((_done, fail) => {
        signal = (init as RequestInit).signal!;
        signal.addEventListener('abort', () => fail(new DOMException('', 'AbortError')));
      })) as unknown as typeof fetch;
      render(<Watch video={{ id: 'v1', adsAllowed: true }} />);
      await act(async () => { await jest.advanceTimersByTimeAsync(300 + ADS_TIMEOUT_MS - 200); });
      expect(signal!.aborted).toBe(false);
      expect(screen.getByTestId('ad-place')).toBeInTheDocument();
      await act(async () => { await jest.advanceTimersByTimeAsync(400); });
      expect(signal!.aborted).toBe(true);
      expect(screen.queryByTestId('ad-place')).toBeNull();
      expect(screen.queryByTestId('ad-card')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the focus after Hide', () => {
  it.each([
    ['Home, whose main has no id', <main key="m"><HomeAd /></main>],
    ['the video page, whose main has one', <main key="m" id="main-content"><Watch video={{ id: 'v1', adsAllowed: true }} /></main>],
  ])('goes to the page: %s', async (_name, page) => {
    const scrolled = jest.fn();
    Element.prototype.scrollIntoView = scrolled;
    render(page);
    fireEvent.click(await screen.findByTestId('ad-menu'));
    fireEvent.click(screen.getByTestId('ad-hide'));
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
    expect(scrolled).not.toHaveBeenCalled();
  });
});

describe('the video page', () => {
  it('keeps the place from the start, and leaves no empty box when there is no ad', async () => {
    serve([]);
    render(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    expect(screen.getByTestId('ad-place')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('ad-place')).toBeNull());
    expect(screen.queryByTestId('ad-card')).toBeNull();
  });

  it('the next video is another opening, and one that may not have an ad loses it at once', async () => {
    const { rerender } = render(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    await screen.findByText('Dalw Water 1');
    serve([ad(2)]);
    rerender(<Watch video={{ id: 'v2', adsAllowed: true }} />);
    expect(screen.queryByText('Dalw Water 1')).toBeNull();
    await screen.findByText('Dalw Water 2');
    rerender(<Watch video={{ id: 'v3', adsAllowed: false }} />);
    expect(screen.queryByTestId('ad-card')).toBeNull();
  });

  it('drawn again, the ad stays the same and is not asked for twice', async () => {
    const { rerender } = render(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    await screen.findByTestId('ad-card');
    rerender(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    await settle();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
