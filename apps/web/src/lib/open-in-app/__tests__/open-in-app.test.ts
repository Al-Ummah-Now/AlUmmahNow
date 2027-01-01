import { storeListings } from '@al-ummah/tenancy';
import { pageBrand } from '@/lib/brand';
import { appPath, openInAppHref, type OpenInAppTarget } from '../address';
import { isAndroidPhone, openInAppFor } from '../eligible';
import { fromAppScript } from '../from-app-script';

jest.mock('@/lib/brand', () => ({ ...jest.requireActual('@/lib/brand'), pageBrand: jest.fn() }));
let mockEnvironment = 'production';
jest.mock('@/lib/runtime-config', () => ({ ...jest.requireActual('@/lib/runtime-config'), getEnvironment: () => mockEnvironment }));

const brand = jest.requireActual('@/lib/brand').pageBrand();
const PHONE = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36';

beforeEach(() => {
  mockEnvironment = 'production';
  (pageBrand as jest.Mock).mockReturnValue(brand);
});

describe('which devices', () => {
  it.each([
    ['Chrome', PHONE],
    ['Samsung Internet', 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36'],
    ['Firefox', 'Mozilla/5.0 (Android 15; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0'],
    ['Telegram', `${PHONE} Telegram-Android/12.2.1 (Google Pixel 8; Android 15; SDK 35; HIGH)`],
    ['Facebook', 'Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/147.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/540.0.0.0;]'],
    ['Instagram', 'Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/147.0.0.0 Mobile Safari/537.36 Instagram 410.0.0.0 Android'],
  ])('a phone: %s', (_name, ua) => expect(isAndroidPhone(ua)).toBe(true));

  it.each([
    ['none', undefined],
    ['an Android tablet', 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36'],
    ['a Firefox tablet', 'Mozilla/5.0 (Android 15; Tablet; rv:146.0) Gecko/146.0 Firefox/146.0'],
    ['a TV', 'Mozilla/5.0 (Linux; Android 12; BRAVIA 4K VH2) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'],
    ['a Fire TV', 'Mozilla/5.0 (Linux; Android 9; AFTKA Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'],
    ['an iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'],
    ['a computer', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36'],
    ['a Windows phone', 'Mozilla/5.0 (Windows Phone 10.0; Android 6.0.1; Microsoft; Lumia 950) AppleWebKit/537.36 Chrome/52.0 Mobile Safari/537.36 Edge/15.0'],
    ['Google', 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'],
    ['Telegram’s link preview', 'TelegramBot (like TwitterBot)'],
  ])('not a phone: %s', (_name, ua) => expect(isAndroidPhone(ua)).toBe(false));
});

describe('who gets the bar', () => {
  it('a phone, on a brand whose viewer app is on Google Play', () => {
    const [listing] = storeListings(brand, 'production');
    expect(openInAppFor(PHONE, undefined)).toEqual({ packageName: 'net.alummahnow.app', webHost: 'videos.alummahnow.net', icon: '/icon-192.png', storeUrl: listing.url });
  });
  it.each(['qa', 'stage', 'preview', ''])('never on %s: its apps are in no store', (environment) => {
    mockEnvironment = environment;
    expect(openInAppFor(PHONE, undefined)).toBeNull();
  });
  it('not for a brand without the viewer on Google Play', () => {
    for (const stores of [undefined, {}, { googlePlay: ['studio'] }, { appStore: { viewer: '1' } }]) {
      (pageBrand as jest.Mock).mockReturnValue({ ...brand, stores });
      expect(openInAppFor(PHONE, undefined)).toBeNull();
    }
  });
  it('not once it was closed', () => {
    expect(openInAppFor(PHONE, 'closed')).toBeNull();
    expect(openInAppFor(PHONE, 'else')).not.toBeNull();
  });
});

describe('the address', () => {
  const app = { packageName: 'net.alummahnow.app', webHost: 'videos.alummahnow.net', icon: '', storeUrl: { en: 'https://play.google.com/store/apps/details?id=net.alummahnow.app&hl=en', ar: 'https://play.google.com/store/apps/details?id=net.alummahnow.app&hl=ar' } };

  it('is whole: the page, the app, and Google Play in the same language', () => {
    expect(openInAppHref(app, { kind: 'video', id: 'v_1-a' }, 'ar', 83.9)).toBe(
      'intent://videos.alummahnow.net/ar/video/v_1-a?t=83#Intent;scheme=https;package=net.alummahnow.app;S.browser_fallback_url=https%3A%2F%2Fplay.google.com%2Fstore%2Fapps%2Fdetails%3Fid%3Dnet.alummahnow.app%26hl%3Dar;end',
    );
  });

  // The paths AlUmmahNowAndroid's AppLinkParser takes
  it.each<[OpenInAppTarget, string]>([
    [{ kind: 'video', id: 'a' }, '/en/video/a'],
    [{ kind: 'short', id: 'a' }, '/en/shorts/a'],
    [{ kind: 'live', id: 'a' }, '/en/live/a'],
    [{ kind: 'playlist', id: 'a' }, '/en/playlist/a'],
    [{ kind: 'post', id: 'a' }, '/en/post/a'],
    [{ kind: 'channel', handle: 'noor.channel' }, '/en/@noor.channel'],
  ])('%j', (target, path) => expect(appPath(target, 'en')).toBe(path));

  it('takes a start time for a video only, from one second to a day', () => {
    const start = (target: OpenInAppTarget, seconds: number | null) => /\?t=(\d+)#/.exec(openInAppHref(app, target, 'en', seconds)!)?.[1];
    expect(start({ kind: 'video', id: 'a' }, 1)).toBe('1');
    expect(start({ kind: 'video', id: 'a' }, 86_400)).toBe('86400');
    for (const none of [null, 0, 0.9, -5, NaN, Infinity, 86_401]) expect(start({ kind: 'video', id: 'a' }, none)).toBeUndefined();
    for (const kind of ['short', 'live', 'playlist', 'post'] as const) expect(start({ kind, id: 'a' }, 30)).toBeUndefined();
  });

  it('is never made of an id or handle that is not one', () => {
    for (const id of ['', 'a/b', 'a;package=evil', 'a#Intent', 'a?b', '..', 'a b']) expect(openInAppHref(app, { kind: 'video', id }, 'en')).toBeNull();
    for (const handle of ['', 'a/b', 'a;end', 'a#b', 'a b']) expect(openInAppHref(app, { kind: 'channel', handle }, 'en')).toBeNull();
  });
});

describe('a tab our own app opened', () => {
  const marked = (referrer: string) => {
    document.documentElement.removeAttribute('data-from-app');
    Object.defineProperty(document, 'referrer', { configurable: true, value: referrer });
    window.eval(fromAppScript('net.alummahnow.app'));
    return document.documentElement.hasAttribute('data-from-app');
  };
  it('is marked, and no other', () => {
    expect(marked('android-app://net.alummahnow.app/')).toBe(true);
    expect(marked('android-app://net.alummahnow.app')).toBe(true);
    for (const other of ['', 'https://www.google.com/', 'android-app://net.alummahnow.apple/', 'android-app://com.whatsapp/']) expect(marked(other)).toBe(false);
  });
});
