import { act, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import type { Player } from 'video.js';
import type { OpenInAppTarget } from '@/lib/open-in-app/address';
import { AR_TRANSLATIONS } from '@/lib/i18n/translations/ar';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { OpenInAppBar } from '../OpenInAppBar';
import { MISSED_AFTER_MS, OpenInAppProvider } from '../OpenInAppProvider';

let mockLang: 'en' | 'ar' = 'en';
let mockQuery = '';
jest.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(mockQuery) }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ lang: mockLang, t: mockLang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS }) }));

const APP = { packageName: 'net.alummahnow.app', webHost: 'videos.alummahnow.net', icon: '/icon-192.png', storeUrl: { en: 'https://play.google.com/x&hl=en', ar: 'https://play.google.com/x&hl=ar' } };
const VIDEO: OpenInAppTarget = { kind: 'video', id: 'v1' };
const bar = (props: Partial<React.ComponentProps<typeof OpenInAppBar>> = {}, app: typeof APP | null = APP) => (
  <OpenInAppProvider app={app}><OpenInAppBar target={VIDEO} place="player" {...props} /></OpenInAppProvider>
);
const playing = (over: Record<string, unknown> = {}) => {
  const player = { isDisposed: () => false, ended: () => false, currentTime: () => 83.6, played: () => ({ length: 1 }), pause: jest.fn(), ...over };
  return { ref: { current: player as unknown as Player }, pause: player.pause };
};
const link = () => screen.getByTestId('open-in-app-link') as HTMLAnchorElement;
/** jsdom follows no intent: address */
const press = () => fireEvent.click(link());
const start = () => /\?t=(\d+)#/.exec(link().href)?.[1];
const visible = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'error').mockImplementation(() => undefined); // jsdom: "Not implemented: navigation"
  mockLang = 'en';
  mockQuery = '';
  visible('visible');
  document.cookie = 'aun_open_in_app=; Max-Age=0; Path=/';
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

it('is whole in the server HTML, with the start time of the page’s address', () => {
  mockQuery = 't=1m30s';
  const html = renderToString(bar());
  expect(html).toContain('intent://videos.alummahnow.net/en/video/v1?t=90#Intent;scheme=https;package=net.alummahnow.app;');
  expect(renderToString(bar({}, null))).toBe('');
  expect(renderToString(<OpenInAppBar target={VIDEO} place="player" />)).toBe('');
});

it.each(['en', 'ar'] as const)('%s: names the app, the button and Close, and claims nothing about the phone', (lang) => {
  mockLang = lang;
  render(bar());
  const t = lang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS;
  expect(screen.getByRole('region', { name: t.openInApp.label.replace('{app}', t.common.appName) })).toBeInTheDocument();
  expect(link()).toHaveTextContent(t.openInApp.open);
  expect(link().href).toContain(`/${lang}/video/v1#Intent`);
  expect(screen.getByRole('button', { name: t.openInApp.hide })).toBeInTheDocument();
  expect(document.body.textContent).not.toMatch(/install|مثب/i);
});

it('a press goes on from the second that plays, and pauses the page', () => {
  const { ref, pause } = playing();
  render(bar({ player: ref }));
  const event = createEvent.click(link());
  fireEvent(link(), event);
  expect(start()).toBe('83');
  expect(pause).toHaveBeenCalledTimes(1);
  expect(event.defaultPrevented).toBe(false);
});

it('before anything has played it keeps the address’s time; at the end it starts again', () => {
  mockQuery = 't=40';
  const { rerender } = render(bar({ player: playing({ currentTime: () => 0, played: () => ({ length: 0 }) }).ref }));
  press();
  expect(start()).toBe('40');
  rerender(bar({ player: playing({ currentTime: () => 0 }).ref }));
  press();
  expect(start()).toBeUndefined();
  rerender(bar({ player: playing({ ended: () => true }).ref }));
  press();
  expect(start()).toBeUndefined();
});

it('a Short is paused and starts at its beginning', () => {
  const { ref, pause } = playing();
  render(bar({ target: { kind: 'short', id: 's1' }, player: ref }));
  press();
  expect(link().href).toContain('/en/shorts/s1#Intent');
  expect(pause).toHaveBeenCalled();
});

it('a press that leads nowhere offers Google Play, on that page only', () => {
  const { rerender } = render(bar());
  press();
  act(() => { jest.advanceTimersByTime(MISSED_AFTER_MS - 1); });
  expect(screen.queryByTestId('open-in-app-store')).toBeNull();
  act(() => { jest.advanceTimersByTime(1); });
  expect(screen.getByRole('status')).toHaveTextContent('Didn’t open? Get it on Google Play');
  expect(screen.getByTestId('open-in-app-store')).toHaveAttribute('href', APP.storeUrl.en);
  rerender(bar({ target: { kind: 'video', id: 'v2' } }));
  expect(screen.queryByTestId('open-in-app-store')).toBeNull();
});

it('says nothing when the app opened, also when the visitor is soon back', () => {
  render(bar());
  press();
  act(() => { visible('hidden'); visible('visible'); jest.advanceTimersByTime(MISSED_AFTER_MS * 2); });
  expect(screen.queryByTestId('open-in-app-store')).toBeNull();
});

it('Close takes every bar away and is remembered for 90 days', () => {
  const write = jest.spyOn(Document.prototype, 'cookie', 'set');
  render(<OpenInAppProvider app={APP}><OpenInAppBar target={VIDEO} place="player" /><OpenInAppBar target={{ kind: 'post', id: 'p' }} place="post" /></OpenInAppProvider>);
  fireEvent.click(screen.getAllByTestId('open-in-app-close')[0]);
  expect(screen.queryByTestId('open-in-app')).toBeNull();
  expect(write).toHaveBeenCalledWith('aun_open_in_app=closed; Path=/; Max-Age=7776000; SameSite=Lax');
});
