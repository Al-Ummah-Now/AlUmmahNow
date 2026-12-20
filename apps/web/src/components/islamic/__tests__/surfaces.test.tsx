/**
 * The Islamic surfaces against the API's own shapes: nothing shows until the viewer turns it on, then
 * the strip, the prayer page, the Ramadan section, the Hijri date and the pause at prayer time.
 */
import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';

const mockLang = { lang: 'en' as 'en' | 'ar' };
const mockFeatures: { features: Record<string, boolean> } = { features: {} };
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang.lang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang.lang,
    dir: mockLang.lang === 'ar' ? 'rtl' : 'ltr',
    isRTL: mockLang.lang === 'ar',
  }),
}));
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: mockFeatures.features }) }));
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthInfo: async () => ({ accessToken: null, channelId: null }) }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock('@/components/viewer-blocks/ViewerBlocksProvider', () => ({ useViewerBlocks: () => ({ filter: (items: unknown[]) => items }) }));
jest.mock('@/components/videoCard/index', () => ({ __esModule: true, default: (v: { title: string }) => <a data-testid="card">{v.title}</a> }));
jest.mock('@/components/videoCard/rtl/index', () => ({ __esModule: true, default: (v: { title: string }) => <a data-testid="card">{v.title}</a> }));
jest.mock('next/navigation', () => ({ notFound: jest.fn(), usePathname: () => '/en', useRouter: () => ({ push: jest.fn() }), useSearchParams: () => new URLSearchParams() }));

import { DEVICE_KEY, resetIslamicPrefs } from '@/lib/islamic/prefs';
import { resetPrayerMonths } from '@/lib/islamic/prayer-api';
import { HijriSecondaryDate } from '../HijriSecondaryDate';
import { IslamicSettingsSection } from '../IslamicSettingsSection';
import { PrayerReminder } from '../PrayerReminder';
import { PrayerStrip } from '../PrayerStrip';
import { PrayerTimesPage } from '../PrayerTimesCard';
import { RamadanRail } from '../RamadanRail';
import { useSalahPause } from '../SalahPauseCard';

const CAIRO = { id: '360630', name: 'Cairo', nameAr: 'القاهرة', country: 'EG', timeZone: 'Africa/Cairo', latitude: 30.0626, longitude: 31.2497 };
const CITIES = '360630\t30.0626\t31.2497\tEG\tAfrica/Cairo\tCairo\tالقاهرة\n361058\t31.2018\t29.9158\tEG\tAfrica/Cairo\tAlexandria\tالإسكندرية\n';
let hijriMonth = 7;
let season: unknown = null;
let prayerDown = false;

const days = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return Array.from({ length: new Date(Date.UTC(y, m, 0)).getUTCDate() }, (_, i) => {
    const date = `${month}-${String(i + 1).padStart(2, '0')}`;
    const at = (hhmm: string) => `${date}T${hhmm}:00.000Z`;
    return { date, times: { fajr: at('03:15'), sunrise: at('04:48'), dhuhr: at('09:54'), asr: at('12:42'), maghrib: at('15:00'), isha: at('16:23') }, hijri: { day: i + 1, month: hijriMonth, year: 1448 } };
  });
};

const realFetch = global.fetch;
let urls: string[] = [];
beforeEach(() => {
  // 24 December 2026, 1:55 PM in Cairo (no clock change there in winter: UTC+2)
  jest.useFakeTimers({ now: Date.parse('2026-12-24T11:55:00.000Z'), doNotFake: ['queueMicrotask', 'nextTick'] });
  window.localStorage.clear();
  resetIslamicPrefs();
  resetPrayerMonths();
  mockLang.lang = 'en';
  mockFeatures.features = { prayerTimes: true, qibla: true, hijriCalendar: true, ramadanMode: true };
  hijriMonth = 7;
  season = null;
  prayerDown = false;
  urls = [];
  global.fetch = jest.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    urls.push(input);
    expect(init?.credentials).toBe('omit');
    expect(init?.headers).toBeUndefined();
    const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }), text: async () => String(data) });
    if (url.pathname === '/api/v1/prayer-cities/lookup') return ok({ city: CAIRO, defaultMethod: 5 });
    if (url.pathname === '/api/v1/prayer-cities') return ok(CITIES);
    if (url.pathname === '/api/v1/islamic/season') return ok({ season });
    const month = url.searchParams.get('month')!;
    if (url.pathname === '/api/v1/hijri') return ok({ days: days(month).map(({ date, hijri }) => ({ date, hijri })) });
    if (prayerDown) return { ok: false, status: 503, json: async () => ({}) };
    return ok({ month, method: 5, asr: 'standard', days: days(month), credits: { provider: null, cities: {} } });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  jest.useRealTimers();
  global.fetch = realFetch;
});

const turnOn = (more: object = {}) => window.localStorage.setItem(DEVICE_KEY, JSON.stringify({ enabled: true, cityId: '360630', ...more }));
const settle = () => act(async () => { await jest.advanceTimersByTimeAsync(50); });

describe('off by default', () => {
  it('shows nothing and asks the API for nothing', async () => {
    const { container } = render(<><PrayerStrip /><RamadanRail /><HijriSecondaryDate value="2026-12-12T12:00:00Z" lang="en" /></>);
    await settle();
    expect(container.textContent).toBe('');
    expect(urls).toEqual([]);
  });

  it('shows nothing when the admin switches are off, whatever the viewer chose', async () => {
    turnOn();
    mockFeatures.features = {};
    const { container } = render(<><PrayerStrip /><RamadanRail /><IslamicSettingsSection /></>);
    await settle();
    expect(container.textContent).toBe('');
    expect(urls).toEqual([]);
  });
});

describe('prayer times', () => {
  it('the strip names the next prayer, how long until it and the city', async () => {
    turnOn();
    render(<PrayerStrip />);
    await settle();
    expect(screen.getByTestId('prayer-strip').getAttribute('aria-label')).toBe('Next prayer: Asr 2:42 PM · in 47 min · Cairo');
    expect(urls.some((u) => u.includes('/prayer-times?city=360630&month=2026-12&method=auto&asr=standard'))).toBe(true);
  });

  it('says it in Arabic', async () => {
    turnOn();
    mockLang.lang = 'ar';
    render(<PrayerStrip />);
    await settle();
    expect(screen.getByTestId('prayer-strip').getAttribute('aria-label')).toBe('الصلاة التالية: العصر ٢:٤٢ م، بعد ٤٧ دقيقة، القاهرة');
  });

  it('the page lists the day, the next prayer, the method and the Qibla, with no outside credit', async () => {
    turnOn();
    render(<PrayerTimesPage />);
    await settle();
    expect(screen.getByTestId('prayer-asr').getAttribute('data-next')).toBe('true');
    expect(screen.getByTestId('prayer-dhuhr').getAttribute('data-past')).toBe('true');
    expect(screen.getByTestId('prayer-maghrib').textContent).toContain('5:00 PM');
    expect(screen.getByTestId('prayer-hijri').textContent).toBe('24 Rajab 1448 AH');
    expect(screen.getByTestId('qibla-bearing').textContent).toBe('136° from true north');
    expect(screen.getByTestId('prayer-card').textContent).toContain('Egyptian General Authority');
    expect(screen.getByTestId('prayer-card').textContent).not.toContain('Times by');
  });

  it('says so when the times can’t be read, and never fills them in', async () => {
    turnOn();
    prayerDown = true;
    render(<PrayerTimesPage />);
    await settle();
    expect(screen.getByRole('status').textContent).toBe('Prayer times can’t be loaded right now. Try again later.');
    expect(screen.queryByTestId('prayer-fajr')).toBeNull();
  });
});

describe('Hijri date', () => {
  it('follows the date shown, with the viewer’s own day', async () => {
    turnOn({ hijriShiftDays: 1 });
    render(<p data-testid="line"><HijriSecondaryDate value="2026-12-12T12:00:00Z" lang="en" /></p>);
    await settle();
    expect(screen.getByTestId('hijri-date').textContent).toBe('13 Rajab 1448 AH');
  });
});

describe('Ramadan', () => {
  it('stays away outside Ramadan', async () => {
    turnOn();
    render(<RamadanRail />);
    await settle();
    expect(screen.queryByTestId('ramadan-rail')).toBeNull();
  });

  it('in Ramadan shows what comes next, and the season’s videos when there are any', async () => {
    turnOn();
    hijriMonth = 9;
    const { unmount } = render(<RamadanRail />);
    await settle();
    expect(screen.getByRole('region', { name: 'Ramadan' }).textContent).toContain('Iftar 5:00 PM · Suhoor ends 5:15 AM');
    expect(screen.queryByTestId('home-rail-list')).toBeNull();
    unmount();
    season = { kind: 'ramadan', title: { en: 'Nights of Ramadan', ar: 'ليالي رمضان' }, videos: [{ id: 'v1', title: 'Taraweeh', channelId: 'c1' }] };
    render(<RamadanRail />);
    await settle();
    expect(screen.getByRole('region', { name: 'Nights of Ramadan' })).toBeTruthy();
    expect(screen.getAllByTestId('card')).toHaveLength(1);
  });
});

describe('pause at prayer time', () => {
  function player() {
    const handlers: Record<string, Array<() => void>> = {};
    let paused = false;
    return {
      paused: () => paused,
      pause: jest.fn(() => { paused = true; }),
      play: jest.fn(() => { paused = false; handlers.play?.forEach((h) => h()); handlers.playing?.forEach((h) => h()); }),
      on: (name: string, h: () => void) => { (handlers[name] ??= []).push(h); },
      off: (name: string, h: () => void) => { handlers[name] = (handlers[name] ?? []).filter((x) => x !== h); },
    };
  }

  it('pauses once when the time begins; Resume later leaves a Resume button, and nothing resumes by itself', async () => {
    turnOn({ pauseAtPrayer: true });
    const p = player();
    const { result } = renderHook(() => useSalahPause(p as never));
    await settle();
    expect(p.pause).not.toHaveBeenCalled();
    await act(async () => { await jest.advanceTimersByTimeAsync(48 * 60_000); });
    expect(p.pause).toHaveBeenCalledTimes(1);
    expect(result.current.pause?.name).toBe('asr');
    act(() => result.current.resumeLater());
    expect(result.current).toMatchObject({ pause: null, resumeShown: true });
    await act(async () => { await jest.advanceTimersByTimeAsync(5 * 60_000); });
    expect(p.play).not.toHaveBeenCalled();
    act(() => result.current.resume());
    expect(p.play).toHaveBeenCalledTimes(1);
    expect(result.current.resumeShown).toBe(false);
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    expect(p.pause).toHaveBeenCalledTimes(1);
  });

  it('does nothing unless the viewer asked for it', async () => {
    turnOn();
    const p = player();
    renderHook(() => useSalahPause(p as never));
    await act(async () => { await jest.advanceTimersByTimeAsync(60 * 60_000); });
    expect(p.pause).not.toHaveBeenCalled();
  });
});

describe('settings', () => {
  it('turning it on shows the rows; a city is found by name on the device', async () => {
    render(<IslamicSettingsSection />);
    await settle();
    expect(screen.queryByTestId('islamic-rows')).toBeNull();
    fireEvent.click(screen.getByTestId('islamic-master'));
    expect(screen.getByTestId('islamic-city').textContent).toBe('No city chosen');
    fireEvent.click(screen.getByRole('button', { name: 'Choose a city' }));
    await settle();
    fireEvent.change(screen.getByRole('combobox', { name: 'Search for a city' }), { target: { value: 'cai' } });
    expect(within(screen.getByRole('listbox', { name: 'City' })).getByRole('option').textContent).toBe('Cairo, Egypt');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Search for a city' }), { key: 'Enter' });
    await settle();
    expect(screen.getByTestId('islamic-city').textContent).toBe('Cairo');
    expect((screen.getByTestId('islamic-method') as HTMLSelectElement).selectedOptions[0].textContent).toBe('Automatic — Egyptian General Authority');
    expect(urls.some((u) => u.includes('cai'))).toBe(false);
  });

  it('the viewer’s coordinates are used here and go nowhere', async () => {
    turnOn({ cityId: null });
    const getCurrentPosition = jest.fn((ok: (p: unknown) => void) => ok({ coords: { latitude: 31.19123, longitude: 29.90456 } }));
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition } });
    render(<IslamicSettingsSection />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Use my location' }));
    await settle();
    expect(JSON.parse(window.localStorage.getItem(DEVICE_KEY)!).cityId).toBe('361058');
    await waitFor(() => expect(urls.some((u) => u.includes('lookup?id=361058'))).toBe(true));
    expect(JSON.stringify(urls) + JSON.stringify({ ...window.localStorage })).not.toMatch(/31\.19|29\.90/);
  });

  it('a refused location says so and offers the search', async () => {
    turnOn({ cityId: null });
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition: (_: unknown, no: () => void) => no() } });
    render(<IslamicSettingsSection />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Use my location' }));
    await settle();
    expect(screen.getByRole('alert').textContent).toBe('We couldn’t find your location. Search for your city instead.');
    expect(screen.getByRole('combobox', { name: 'Search for a city' })).toBeTruthy();
  });
});

describe('the prayer reminder', () => {
  const at = (iso: string) => jest.setSystemTime(Date.parse(iso));
  const visible = (state: string) => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  afterEach(() => visible('visible'));

  it('comes once, 10 minutes before a chosen prayer, and goes by itself', async () => {
    turnOn({ reminders: { maghrib: true } });
    at('2026-12-24T14:49:00.000Z');
    render(<PrayerReminder />);
    await settle();
    expect(screen.queryByTestId('prayer-reminder')).toBeNull();
    await act(async () => { await jest.advanceTimersByTimeAsync(75_000); });
    expect(screen.getByTestId('prayer-reminder')).toHaveTextContent('Maghrib in 10 minutes');
    expect(screen.getByTestId('prayer-reminder')).toHaveTextContent('5:00 PM, Cairo');
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    expect(screen.queryByTestId('prayer-reminder')).toBeNull();
  });

  it('never comes for a prayer that was not chosen', async () => {
    turnOn({ reminders: { fajr: true } });
    at('2026-12-24T14:52:00.000Z');
    render(<PrayerReminder />);
    await settle();
    expect(screen.queryByTestId('prayer-reminder')).toBeNull();
  });

  it('is left to the tab in view', async () => {
    turnOn({ reminders: { maghrib: true } });
    at('2026-12-24T14:52:00.000Z');
    visible('hidden');
    render(<PrayerReminder />);
    await settle();
    expect(screen.queryByTestId('prayer-reminder')).toBeNull();
    visible('visible');
    await act(async () => { await jest.advanceTimersByTimeAsync(16_000); });
    expect(screen.getByTestId('prayer-reminder')).toBeInTheDocument();
  });

  it('is chosen per prayer in settings and kept on the device', async () => {
    turnOn();
    render(<IslamicSettingsSection />);
    await settle();
    fireEvent.click(within(screen.getByTestId('islamic-row-reminders')).getByRole('button', { name: 'Fajr' }));
    expect(JSON.parse(window.localStorage.getItem(DEVICE_KEY)!).reminders).toMatchObject({ fajr: true, maghrib: false });
  });
});

describe('before iftar', () => {
  it.each([['2026-12-24T14:35:00.000Z', 'Iftar in 25 min'], ['2026-12-24T13:30:00.000Z', null], ['2026-12-24T15:10:00.000Z', null]])('at %s: %s', async (now, line) => {
    hijriMonth = 9;
    turnOn();
    jest.setSystemTime(Date.parse(now));
    render(<RamadanRail />);
    await settle();
    expect(screen.getByTestId('ramadan-rail')).toBeInTheDocument();
    if (line) expect(screen.getByTestId('iftar-live')).toHaveTextContent(line);
    else expect(screen.queryByTestId('iftar-live')).toBeNull();
  });
});
