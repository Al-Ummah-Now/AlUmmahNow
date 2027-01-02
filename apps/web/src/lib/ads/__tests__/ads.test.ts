/** What the website keeps and says about direct ads (docs/features/ads.md). */
import type { AdItem } from '@al-ummah/shared-types';
import { HIDDEN_ADS_KEY, HIDDEN_ADS_MAX, forgetHiddenAds, hideAd, readHiddenAds } from '../hidden';
import { isInsideApp, noteInsideApp } from '../inside-app';
import { pageBrand } from '@/lib/brand';
import { aboutAd, adCardText } from '../text';
import { fetchAds } from '../fetch';

const id = (n: number) => `adc_${n.toString(16).padStart(32, '0')}`;
const AD: AdItem = {
  id: id(1),
  sponsor: { name: 'dalw.example', kind: 'sponsor' },
  paidBy: null,
  headline: 'dalw.example',
  body: null,
  image: { url: 'https://images.test/ads/well.jpg', alt: 'dalw.example' },
  link: { url: 'https://dalw.example/wells', domain: 'dalw.example' },
  weight: 1,
  startsAt: '2027-01-05T05:00:00.000Z',
  endsAt: '2027-02-05T05:00:00.000Z',
};

describe('hidden ads', () => {
  beforeEach(forgetHiddenAds);

  it('keeps the newest 200 on the device, each once', () => {
    for (let n = 0; n < HIDDEN_ADS_MAX + 5; n += 1) hideAd(id(n));
    hideAd(id(100));
    const kept = readHiddenAds();
    expect(kept).toHaveLength(HIDDEN_ADS_MAX);
    expect(kept[0]).toBe(id(100));
    expect(kept).not.toContain(id(0));
    expect(new Set(kept).size).toBe(kept.length);
    expect(JSON.parse(localStorage.getItem(HIDDEN_ADS_KEY)!)).toEqual(kept);
  });

  it('reads nothing from a broken or foreign value', () => {
    for (const value of ['{', '"x"', '[1,"adc_1"]']) {
      localStorage.setItem(HIDDEN_ADS_KEY, value);
      expect(readHiddenAds()).toEqual([]);
    }
  });
});

describe('inside one of our apps', () => {
  const open = (path: string, referrer = '') => {
    window.history.replaceState(null, '', path);
    Object.defineProperty(document, 'referrer', { value: referrer, configurable: true });
    noteInsideApp();
    return isInsideApp();
  };
  beforeEach(() => sessionStorage.clear());

  it('the mark holds for the pages that follow in the tab', () => {
    expect(open('/en')).toBe(false);
    expect(open('/en/help?inapp=1')).toBe(true);
    expect(open('/en')).toBe(true);
    sessionStorage.clear();
    expect(open('/en?inapp=0')).toBe(false);
  });

  it('an Android app of ours is known by its referrer, another app is not', () => {
    expect(open('/en', 'android-app://com.google.android.gm/')).toBe(false);
    expect(open('/en', `android-app://${pageBrand().apps.android!.viewer}/`)).toBe(true);
  });
});

describe('About this ad', () => {
  it('says whose it is, why it shows and what is not used, and not a word about money', () => {
    expect(aboutAd(AD, 'en').map((p) => p.body)).toEqual([
      'dalw.example',
      'Everyone sees the same ads. They are not chosen for you.',
      'Your account, your watch history, your searches and your location. We only count totals: how many times the ad was shown and opened.',
    ]);
    expect(aboutAd(AD, 'ar')).toHaveLength(3);
  });

  it('Arabic has no Latin letters', () => {
    for (const text of Object.values(adCardText('ar'))) expect(text.replace(/\{\w+\}/g, '')).not.toMatch(/[0-9A-Za-z]/);
  });
});

describe('asking for ads', () => {
  const answer = (body: unknown, ok = true) => jest.fn().mockResolvedValue({ ok, status: ok ? 200 : 500, json: async () => body });
  const ask = () => fetchAds('home', 'en', new AbortController().signal);

  it('sends the place, the platform and the language, and nothing about the person', async () => {
    global.fetch = answer({ success: true, version: 1, ads: [AD] });
    await expect(ask()).resolves.toEqual([AD]);
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect([...new URL(url, 'https://x.test').searchParams]).toEqual([['surface', 'home'], ['platform', 'web'], ['lang', 'en']]);
    expect(Object.keys(init).sort()).toEqual(['credentials', 'signal']);
    expect(init.credentials).toBe('omit');
  });

  it('a refusal, a lost connection or an unknown version is no ads', async () => {
    global.fetch = answer({}, false);
    await expect(ask()).resolves.toEqual([]);
    global.fetch = jest.fn().mockRejectedValue(new TypeError('blocked'));
    await expect(ask()).resolves.toEqual([]);
    global.fetch = answer({ success: true, version: 2, ads: [AD] });
    await expect(ask()).resolves.toEqual([]);
  });
});
