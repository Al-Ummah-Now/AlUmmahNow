/** What the website keeps and says about our own ads (wiki AUN-ADS §3, §12). */
import type { AdItem } from '@al-ummah/shared-types';
import { HIDDEN_ADS_KEY, HIDDEN_ADS_MAX, forgetHiddenAds, hideAd, readHiddenAds } from '../hidden';
import { isInsideApp, noteInsideApp } from '../inside-app';
import { pageBrand } from '@/lib/brand';
import { aboutAd, adCardText, adDays } from '../text';
import { fetchAds } from '../fetch';

const id = (n: number) => `adc_${n.toString(16).padStart(32, '0')}`;
const AD: AdItem = {
  id: id(1),
  sponsor: { name: 'Dalw Water Trust', kind: 'sponsor' },
  paidBy: null,
  headline: 'Clean water for 12 villages',
  body: 'Dalw repairs wells.',
  image: { url: 'https://images.test/ads/well.jpg', alt: 'A stone well' },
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
  it('says who, who paid, why with the days as chosen, and what is not used', () => {
    expect(aboutAd(AD, 'en').map((p) => p.body)).toEqual([
      'Dalw Water Trust. It paid for this ad.',
      'Everyone who uses the website in English sees it from January 5 to February 4.',
      'Your account, your watch history, your searches and your location. Dalw Water Trust only gets totals: how many times the ad was shown and opened.',
    ]);
    expect(aboutAd({ ...AD, paidBy: 'Sahab Foundation' }, 'en')[0].body).toBe('Dalw Water Trust. Paid for by Sahab Foundation.');
    expect(aboutAd({ ...AD, sponsor: { name: 'Studio', kind: 'own' } }, 'en').map((p) => p.body)).toEqual(['Studio. It is our own ad.', expect.any(String), 'Your account, your watch history, your searches and your location.']);
  });

  it('names the years when the days are in two of them', () => {
    expect(adDays({ startsAt: '2027-12-20T05:00:00.000Z', endsAt: '2028-01-10T05:00:00.000Z' }, 'en')).toEqual({ first: 'December 20, 2027', last: 'January 9, 2028' });
  });

  it('Arabic has its own digits and no Latin letters', () => {
    const { first, last } = adDays(AD, 'ar');
    expect(`${first} ${last}`).toMatch(/٥.*٤/);
    expect(`${first} ${last}`).not.toMatch(/[0-9A-Za-z]/);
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
