/** What counts as shown and as opened (docs/features/ads.md §Counting): half the card for one second in a tab that is in front, each once per page opening. */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { AdItem } from '@al-ummah/shared-types';
import { forgetHiddenAds } from '@/lib/ads/hidden';

let lang = 'en';
let adsOn = true;
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: { ads: adsOn } }) }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ lang, isRTL: false, t: {} }) }));
jest.mock('@/lib/ads/inside-app', () => ({ isInsideApp: () => false }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { HomeAd, useWatchAd, WatchAd } from '../AdSlot';

const ad: AdItem = {
  id: `adc_${'1'.padStart(32, '0')}`,
  sponsor: { name: 'Dalw Water Trust', kind: 'sponsor' },
  paidBy: null,
  headline: 'Clean water',
  body: null,
  image: { url: 'https://images.test/ads/well.jpg', alt: 'A stone well' },
  link: { url: 'https://dalw.example/wells', domain: 'dalw.example' },
  weight: 1,
  startsAt: '2020-01-01T05:00:00.000Z',
  endsAt: '2099-01-01T05:00:00.000Z',
};

/** The observers of the cards on the page; `see` says how much of each is in view */
let observers: { callback: IntersectionObserverCallback; element?: Element }[] = [];
const RealObserver = global.IntersectionObserver;
const see = (ratio: number) =>
  act(() => {
    for (const o of observers) if (o.element?.matches('.ad-card')) o.callback([{ isIntersecting: ratio > 0, intersectionRatio: ratio, target: o.element } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
  });
const wait = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
let visibility: DocumentVisibilityState = 'visible';
/** What lies on top of the card at a height of it (0 to 1); null: the card itself */
let onTop: (height: number) => Element | null = () => null;
const tab = (state: DocumentVisibilityState) => act(() => { visibility = state; document.dispatchEvent(new Event('visibilitychange')); });

const sent = () => (global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).endsWith('/api/ads/count'));
const events = () => sent().map(([, init]) => JSON.parse(init.body).event);

beforeEach(() => {
  jest.useFakeTimers();
  lang = 'en';
  adsOn = true;
  visibility = 'visible';
  jest.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  onTop = () => null;
  // jsdom draws nothing: each card is 400 by 300 in the corner
  const rect = Element.prototype.getBoundingClientRect;
  jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return this.matches('.ad-card') ? ({ left: 0, top: 0, width: 400, height: 300 } as DOMRect) : rect.call(this);
  });
  document.elementFromPoint = (_x, y) => onTop(y / 300) ?? document.querySelector('.ad-card');
  observers = [];
  global.IntersectionObserver = class {
    entry: (typeof observers)[number];
    constructor(callback: IntersectionObserverCallback) {
      this.entry = { callback };
      observers.push(this.entry);
    }
    observe(element: Element) { this.entry.element = element; }
    unobserve() {}
    disconnect() { observers = observers.filter((o) => o !== this.entry); }
    takeRecords() { return []; }
  } as unknown as typeof IntersectionObserver;
  forgetHiddenAds();
  global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true, version: 1, ads: [ad] }) });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  global.IntersectionObserver = RealObserver;
});

async function home() {
  const view = render(<HomeAd />);
  await wait(3000);
  expect(screen.getByTestId('ad-card')).toBeInTheDocument();
  return view;
}

it('sends five values, once, without a cookie, and not before one whole second', async () => {
  await home();
  expect(sent()).toHaveLength(0);
  see(0.6);
  await wait(900);
  expect(sent()).toHaveLength(0);
  await wait(200);
  see(0);
  see(1);
  await wait(5000);
  expect(sent()).toHaveLength(1);
  const [url, init] = sent()[0];
  expect(url).toBe('https://api.test/api/ads/count');
  expect(JSON.parse(init.body)).toEqual({ creative: ad.id, surface: 'home', platform: 'web', language: 'en', event: 'shown' });
  expect(init).toMatchObject({ method: 'POST', credentials: 'omit', keepalive: true, headers: { 'Content-Type': 'text/plain' } });
});

it('less than half, a broken second, or a tab behind another one is not shown', async () => {
  await home();
  see(0.4);
  await wait(3000);
  see(0.7);
  await wait(700);
  see(0.3);
  await wait(700);
  see(0.7);
  await wait(700);
  tab('hidden');
  await wait(5000);
  expect(sent()).toHaveLength(0);
  tab('visible');
  await wait(1100);
  expect(events()).toEqual(['shown']);
});

it('a card under something else is not shown, and its second starts when that is gone', async () => {
  await home();
  onTop = () => document.body;
  see(1);
  await wait(5000);
  expect(sent()).toHaveLength(0);
  // Covered when its second ends
  onTop = () => null;
  await wait(1000);
  onTop = () => document.body;
  await wait(1000);
  expect(sent()).toHaveLength(0);
  // A bar over a third of it leaves more than half
  onTop = (height) => (height < 0.33 ? document.body : null);
  await wait(2000);
  expect(events()).toEqual(['shown']);
});

it('less than half left uncovered is not shown', async () => {
  await home();
  onTop = (height) => (height < 0.6 ? document.body : null);
  see(1);
  await wait(5000);
  expect(sent()).toHaveLength(0);
});

it.each(['fullscreenElement', 'webkitFullscreenElement'] as const)('behind a player that fills the screen (%s) it is not shown', async (key) => {
  const set = (value: Element | null) => {
    Object.defineProperty(document, key, { configurable: true, value });
    act(() => { document.dispatchEvent(new Event(key === 'fullscreenElement' ? 'fullscreenchange' : 'webkitfullscreenchange')); });
  };
  await home();
  see(1);
  await wait(900);
  set(document.createElement('div'));
  await wait(5000);
  expect(sent()).toHaveLength(0);
  set(null);
  await wait(900);
  expect(sent()).toHaveLength(0);
  await wait(200);
  expect(events()).toEqual(['shown']);
  set(document.body);
  Reflect.deleteProperty(document, key);
});

it("nor while an iPhone shows the video in a fullscreen of its own", async () => {
  const video = document.body.appendChild(document.createElement('video'));
  const full = (on: boolean) => {
    Object.defineProperty(video, 'webkitDisplayingFullscreen', { configurable: true, value: on });
    act(() => { video.dispatchEvent(new Event(on ? 'webkitbeginfullscreen' : 'webkitendfullscreen')); });
  };
  await home();
  see(1);
  await wait(900);
  full(true);
  await wait(5000);
  expect(sent()).toHaveLength(0);
  full(false);
  // Full and back between the two looks: that second was broken
  await wait(300);
  full(true);
  await wait(300);
  full(false);
  await wait(900);
  expect(sent()).toHaveLength(0);
  await wait(200);
  expect(events()).toEqual(['shown']);
  video.remove();
});

it('the link counts once, with a click or the middle button, and stays the sponsor\'s own address', async () => {
  await home();
  const link = screen.getByTestId('ad-link');
  link.addEventListener('click', (e) => e.preventDefault());
  fireEvent(link, new MouseEvent('auxclick', { bubbles: true, button: 2 }));
  expect(events()).toEqual([]);
  fireEvent(link, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
  fireEvent.click(link);
  expect(events()).toEqual(['opened']);
  expect(link).toHaveAttribute('href', 'https://dalw.example/wells');
});

it('an ad that goes and comes back in the same opening is not counted again', async () => {
  const view = await home();
  see(1);
  await wait(1100);
  adsOn = false;
  view.rerender(<HomeAd />);
  await wait(100);
  expect(screen.queryByTestId('ad-card')).toBeNull();
  adsOn = true;
  view.rerender(<HomeAd />);
  await wait(3000);
  expect(screen.getByTestId('ad-card')).toBeInTheDocument();
  see(1);
  await wait(1100);
  expect(events()).toEqual(['shown']);
});

it('nor when it comes back so late that the page asks again', async () => {
  const view = await home();
  see(1);
  await wait(1100);
  fireEvent.click(screen.getByTestId('ad-link'));
  adsOn = false;
  view.rerender(<HomeAd />);
  await wait(6 * 60_000);
  const asked = () => (global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes('/api/ads?')).length;
  const before = asked();
  adsOn = true;
  view.rerender(<HomeAd />);
  await wait(3000);
  expect(asked()).toBe(before + 1);
  expect(screen.getByTestId('ad-card')).toBeInTheDocument();
  see(1);
  await wait(1100);
  fireEvent.click(screen.getByTestId('ad-link'));
  expect(events()).toEqual(['shown', 'opened']);
});

it('on the video page a card that changes its place is the same opening, and the next video is another', async () => {
  function Watch({ id, side }: { id: string; side: boolean }) {
    const page = useWatchAd({ id, adsAllowed: true });
    return <WatchAd key={String(side)} page={page} videoId={id} side={side} />;
  }
  const { rerender } = render(<Watch id="v1" side={false} />);
  await wait(3000);
  see(1);
  await wait(1100);
  rerender(<Watch id="v1" side />);
  await wait(100);
  see(1);
  await wait(1100);
  expect(events()).toEqual(['shown']);
  rerender(<Watch id="v2" side />);
  await wait(3000);
  see(1);
  await wait(1100);
  expect(events()).toEqual(['shown', 'shown']);
  // Past a third, which is not looked at long enough, and back to the first
  rerender(<Watch id="v3" side />);
  await wait(100);
  rerender(<Watch id="v2" side />);
  await wait(3000);
  see(1);
  await wait(1100);
  expect(events()).toEqual(['shown', 'shown', 'shown']);
  expect(JSON.stringify(sent())).not.toMatch(/v1|v2/);
});

it('an automated browser sends nothing', async () => {
  Object.defineProperty(navigator, 'webdriver', { configurable: true, value: true });
  await home();
  see(1);
  await wait(2000);
  fireEvent.click(screen.getByTestId('ad-link'));
  expect(sent()).toHaveLength(0);
  Object.defineProperty(navigator, 'webdriver', { configurable: true, value: undefined });
});
