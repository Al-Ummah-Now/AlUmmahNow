/** The admin preview player tries every copy it is given, in order, before it says there is nothing to play. */
import { routerCalls } from './support/next-navigation-stub';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { VideoPlayer } from '../src/app/(protected)/videos/[id]/VideoPlayer';
import en from '../src/i18n/messages/en';

(globalThis as unknown as { React: unknown }).React = React;

const A = 'https://a.example/master.m3u8';
const B = 'https://b.example/playlist.m3u8';
const MP4 = 'https://c.example/video.mp4';

describe('VideoPlayer', () => {
  let dom: JSDOM;
  let native = false;
  let players: Array<{ url: string; dead: boolean; fail: (fatal: boolean, code?: number) => void }> = [];
  /** What the server of a natively played address answers */
  let status = 500;
  const realFetch = globalThis.fetch;
  let unmount = async () => {};

  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
    dom.window.HTMLMediaElement.prototype.canPlayType = () => (native ? 'maybe' : '');
    dom.window.HTMLMediaElement.prototype.load = () => {};
    dom.window.HTMLMediaElement.prototype.pause = () => {};
    (dom.window as unknown as Record<string, unknown>).Hls = class {
      static Events = { ERROR: 'error' };
      static isSupported = () => true;
      me = { url: '', dead: false, fail: (_fatal: boolean, _code?: number) => {} };
      on(_e: string, cb: (e: string, d: { fatal: boolean; response?: { code: number } }) => void) {
        this.me.fail = (fatal, code) => cb('error', { fatal, ...(code ? { response: { code } } : {}) });
      }
      loadSource(url: string) {
        this.me.url = url;
        players.push(this.me);
      }
      attachMedia() {}
      destroy() {
        this.me.dead = true;
      }
    };
  });
  beforeEach(() => {
    globalThis.fetch = (async () => ({ status })) as unknown as typeof fetch;
    status = 500;
    routerCalls.length = 0;
    native = false;
    players = [];
  });
  afterEach(() => unmount());
  after(() => {
    globalThis.fetch = realFetch;
    dom.window.close();
  });

  async function mount(props: Partial<React.ComponentProps<typeof VideoPlayer>>) {
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = () =>
      React.act(async () =>
        root.render(
          React.createElement(
            I18nProvider as unknown as React.FC<Record<string, unknown>>,
            { locale: 'en', theme: 'light' },
            React.createElement(VideoPlayer, { playUrl: null, videoUrl: null, poster: null, title: 'T', ...props, sources: props.sources?.map((s) => ({ ...s })) }),
          ),
        ),
      );
    await render();
    unmount = () => React.act(async () => root.unmount());
    const video = () => container.querySelector('video');
    return {
      render,
      src: () => video()?.getAttribute('src') ?? null,
      says: () => container.textContent!.includes(en.videos.noPreview) || !!container.querySelector('[data-testid="video-preview-failed"]'),
      why: () => container.querySelector<HTMLElement>('[data-testid="video-preview-failed"]')?.dataset.why ?? null,
      text: () => container.textContent!,
      again: () => React.act(async () => container.querySelector<HTMLButtonElement>('[data-testid="video-try-again"]')!.click()),
      fail: (i: number, fatal = true, code?: number) => React.act(async () => players[i]!.fail(fatal, code)),
      elementError: () => React.act(async () => void video()!.dispatchEvent(new dom.window.Event('error'))),
    };
  }

  it('goes to the next copy on a fatal error only, then the MP4, then says so', async () => {
    const p = await mount({ playUrl: A, sources: [{ src: A }, { src: B }], videoUrl: MP4 });
    assert.deepEqual(players.map((x) => x.url), [A]);
    await p.fail(0, false);
    assert.equal(players.length, 1);
    await p.fail(0);
    assert.deepEqual(players.map((x) => [x.url, x.dead]), [[A, true], [B, false]]);
    // A late word from the player that was dropped changes nothing
    await p.fail(0);
    assert.equal(players.length, 2);
    await p.fail(1);
    assert.equal(p.src(), MP4);
    assert.equal(p.says(), false);
    await p.elementError();
    assert.equal(p.says(), true);
  });

  it('does the same where the browser plays HLS itself', async () => {
    native = true;
    const p = await mount({ playUrl: A, sources: [{ src: A }, { src: B }] });
    assert.equal(p.src(), A);
    await p.elementError();
    assert.equal(p.src(), B);
    assert.equal(p.says(), false);
    await p.elementError();
    assert.equal(p.says(), true);
  });

  it('plays playUrl alone from an api-videos that names no sources, and starts once for the same addresses', async () => {
    const old = await mount({ playUrl: A });
    assert.deepEqual(players.map((x) => x.url), [A]);
    assert.equal(old.says(), false);
    await unmount();
    players = [];
    const p = await mount({ playUrl: A, sources: [{ src: A }] });
    await p.render();
    assert.equal(players.length, 1);
  });

  it('says why nothing plays, and "Try again" reads the page again and starts from the first copy', async () => {
    const p = await mount({ sources: [{ src: A }, { src: B }] });
    await p.fail(0, true, 403);
    await p.fail(1, true, 404);
    assert.equal(p.why(), 'expired');
    assert.ok(p.text().includes(en.videos.preview.expired));
    await p.again();
    assert.deepEqual(routerCalls, ['refresh']);
    assert.equal(p.why(), null);
    assert.deepEqual(players.map((x) => x.url), [A, B, A]);
  });

  it('asks the server why, where the browser played it itself', async () => {
    native = true;
    status = 404;
    const p = await mount({ sources: [{ src: A }] });
    await p.elementError();
    await React.act(async () => new Promise((r) => setTimeout(r, 5)));
    assert.equal(p.why(), 'missing');
  });

  it('has black bars beside a tall video in both themes', async () => {
    await mount({ playUrl: A });
    const names = document.querySelector('video')!.className.split(' ');
    assert.deepEqual(names.filter((name) => name.includes('bg-') || name.includes('--film:')), ['bg-[var(--film)]', '[--film:black]']);
  });

  it('a video still being processed says so', async () => {
    assert.ok((await mount({ sources: [], processing: true })).text().includes(en.videos.preview.processing));
  });

  it('says there is nothing to play when there is nothing', async () => {
    assert.equal((await mount({ sources: [] })).says(), true);
  });
});
