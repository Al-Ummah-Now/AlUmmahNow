import { randomInt } from 'node:crypto';
import { expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { consentCookie } from '../test-utils/consent';

/** Built-in site themes (packages/shared-types SITE_THEMES) and the modes each ships. */
export const THEMES = ['lantern', 'zujaj', 'nahas', 'fawanees'] as const;
export const MODES = ['light', 'dark'] as const;
export const LANGS = ['en', 'ar'] as const;
export type Mode = (typeof MODES)[number];

export const USER_ID = 'theme-sweep-user';

/**
 * A key for what one test sets in the shared mock API (mock-server.mjs), which answers every worker at once: added after
 * `--` to the test's token or channel handle. Letters only: some pages are checked for having no Western digits.
 */
export const ownKey = () => Array.from({ length: 5 }, () => String.fromCharCode(97 + randomInt(26))).join('');

/** A local signed-in session (SessionManager reads the cookie as is; nothing is verified or sent anywhere). */
export async function signIn(context: BrowserContext, baseURL: string, opts: { channel?: boolean; token?: string; helps?: string[] } = {}) {
  // `token` picks the mock API's fixture (CHANNEL_FIXTURES). With `channel`, the account owns the mock API's channel c1 (Studio pages)
  // `helps`: channels of someone else that the account is an admin of
  const channels: Record<string, unknown>[] = (opts.helps ?? []).map((id) => ({ id, name: id, isMain: false, userId: 'u2', role: 'admin' }));
  if (opts.channel) channels.unshift({ id: 'c1', name: 'Noor Channel', handle: 'noor', isMain: true, userId: USER_ID });
  const active = opts.channel ? 'c1' : null;
  const session = {
    activeUserId: USER_ID,
    activeChannelId: active,
    accounts: {
      [USER_ID]: {
        userId: USER_ID, email: 'sweep@example.test', displayName: 'Theme Sweep',
        accessToken: opts.token ?? 'local-sweep-token', refreshToken: '', channels, activeChannelId: active, lastActivity: Date.now(),
      },
    },
  };
  await context.addCookies([{ name: 'al_ummah_session', value: encodeURIComponent(JSON.stringify(session)), url: baseURL }, consentCookie(baseURL)]);
  await context.addInitScript(() => {
    // Who starts a navigation (#1941): a page that reloads in the middle of a test ("Execution context
    // was destroyed") is told apart from one the test moved. The stack is the script that asked for it
    // (empty for the browser's own: a typed URL, page.goto); it lands in the failing test's trace.
    (window as unknown as { navigation?: EventTarget }).navigation?.addEventListener('navigate', (event) => {
      const e = event as Event & { navigationType: string; destination: { url: string; sameDocument: boolean } };
      if (e.destination.sameDocument) return; // history.replaceState and hash changes keep the document
      const by = (new Error().stack ?? '').split('\n').slice(2, 10).map((l) => l.trim()).join(' | ');
      console.warn(`[sweep] navigation ${e.navigationType} to ${e.destination.url}${by ? ` by ${by}` : ' by the browser'}`);
    });
  });
}

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

/** Eight notifications, the first two unread, like the owner's report. */
export const NOTIFICATIONS = Array.from({ length: 8 }, (_, i) => ({
  id: `n${i}`,
  category: 'uploads',
  notificationType: 'upload_ready',
  notificationKey: 'uploadReady',
  params: { videoTitle: i === 0 ? 'Bidaa' : `WH${i + 10}_1` },
  actionUrl: null,
  entityId: null,
  isRead: i > 1,
  createdAt: hoursAgo(i === 0 ? 1 : 24 * i),
}));

/** Answers every API call the browser makes; nothing leaves the machine. */
export async function mockApi(page: Page) {
  // The local mock (mock-server.mjs) answers the API; nothing else may leave the machine
  await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (route) => route.abort());
  await page.route(/^https?:\/\/127\.0\.0\.1:\d+\/api\/notifications(\?.*)?$/, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, result: { items: NOTIFICATIONS, nextCursor: null, unreadCount: 2, unseenCount: 2, menuOpen: 'seen' } }) }));
  await page.route(/^wss?:/, (route) => route.abort());
}

/**
 * GET through a Playwright APIRequestContext without pooling keep-alive sockets.
 * Playwright shares one process-wide `http.Agent({ keepAlive: true })` across all
 * APIRequestContext instances, while local Node servers (`next start`, `mock-server.mjs`) close
 * idle keep-alive sockets after 5 s (`keepAliveTimeout`). Sending `Connection: close` stops
 * sockets from idling in the pool between steps; `maxRetries: 2` covers a transport-level
 * `ECONNRESET` only and never retries HTTP 4xx/5xx responses or other errors.
 */
export function localGet(
  request: APIRequestContext,
  url: string,
  options?: Parameters<APIRequestContext['get']>[1],
) {
  const headers = { ...options?.headers };
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'connection')) {
    headers.connection = 'close';
  }
  return request.get(url, {
    ...options,
    headers,
    maxRetries: options?.maxRetries ?? 2,
  });
}

/**
 * The page is usable: React has hydrated it (a click before that is lost: the notifications bell
 * was clicked, focused and never opened) and the header's account area has loaded the session (a
 * pulsing placeholder until then: the account menu trigger and the realtime socket come after).
 */
export async function waitForApp(page: Page, timeout = 60_000) {
  await page.waitForFunction(
    () => [...document.querySelectorAll('button')].some((b) => Object.keys(b).some((k) => k.startsWith('__reactProps$'))),
    undefined,
    { timeout },
  );
  await expect(page.locator('span.aun-acct-btn[aria-hidden="true"]'), 'the header never loaded the session').toHaveCount(0, { timeout });
}

/**
 * The streamed parts of the page are in their places. React sends such a part in a hidden `<div id="S:0">` and moves it
 * in an animation frame. When the page's scripts are faster they draw the part themselves, and until that frame it is in
 * the document twice, one of them hidden. A part that is there twice after this is a real double.
 */
export async function waitForStreamed(page: Page) {
  await expect(page.locator('div[hidden][id^="S:"]'), 'a streamed part was never put in its place').toHaveCount(0);
}

/** Applies a site theme and colour mode the way the server and next-themes do (once the page is usable). */
export async function applyTheme(page: Page, theme: string, mode: Mode) {
  await waitForApp(page);
  await page.evaluate(([t, m]) => {
    try { localStorage.setItem('theme', m); } catch { /* storage blocked */ }
    const html = document.documentElement;
    html.dataset.theme = t;
    html.classList.toggle('dark', m === 'dark');
    html.classList.toggle('light', m === 'light');
    html.style.colorScheme = m;
  }, [theme, mode] as const);
  await page.waitForTimeout(50);
}

export interface Contrast {
  text: string;
  ratio: number;
  fg: string;
  bg: string;
  selector: string;
  /** The text's pixels changed between two screenshots of the same state (a badge arriving, a late repaint): not a measurement */
  unstable?: boolean;
}

/** Turns motion off while measuring: an animated or transitioning colour is not a contrast result. */
const STILL_CSS = '*,*::before,*::after{animation:none!important;transition:none!important}';

/**
 * Rendered contrast of every text element inside `root`, measured from pixels: one screenshot as is,
 * one with all text made transparent. Pixels that differ are glyph pixels; the strongest glyph
 * pixel against the pixel behind it is the text's real contrast. This sees what computed styles miss:
 * text over gradients, glass, images, masks and opacity fades.
 */
export async function measureText(page: Page, root: string): Promise<Contrast[]> {
  // A text with no glyph pixels is either invisible (stays so) or was caught mid-repaint, and a text
  // whose pixels changed while it was measured (a notification badge arriving between the two
  // screenshots) was not measured at all: look again
  let out = await measureOnce(page, root);
  for (let i = 0; i < 4 && out.some((t) => t.fg === '?' || t.unstable); i++) {
    await page.waitForTimeout(400);
    out = await measureOnce(page, root);
  }
  // Still changing after that (live text): the pixels cannot say; axe's colour-contrast check in
  // the same specs reads its computed colours instead
  return out.filter((t) => !t.unstable);
}

async function measureOnce(page: Page, root: string): Promise<Contrast[]> {
  const boxes = await page.evaluate((rootSel) => {
    const out: { text: string; x: number; y: number; w: number; h: number; selector: string }[] = [];
    const measured: Node[] = [];
    const rootEl = document.querySelector(rootSel);
    if (!rootEl) return out;
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || seen.has(el) || !n.textContent?.trim()) continue;
      seen.add(el);
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      // Rendering skipped (a closed <details> body, content-visibility: hidden) or fully
      // transparent (a side-rail row the list edge cuts through, faded by data-cut): nothing is drawn
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ opacityProperty: true })) continue;
      // Disabled controls are exempt from contrast (WCAG 1.4.3, like axe): Subscribe while its
      // status loads, Like before the viewer has a channel to react as
      if (el.closest(':disabled, [aria-disabled="true"]')) continue;
      // Screen-reader-only text is clipped to 1px; it is not seen
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width < 4 || r.height < 6 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      // Only text a person can see now: not scrolled out of a clipping box, not under another layer
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      if (!top || !(el === top || el.contains(top) || top.contains(el))) continue;
      // Screen-reader-only text (.visually-hidden, sr-only): a 1px clipped box
      const own = el.getBoundingClientRect();
      if (own.width <= 1 || own.height <= 1) continue;
      let clipped = false;
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        const o = getComputedStyle(a);
        // Hidden by a clip-path inset (the side rail hides an item its edge would cut, rail-scroll.ts): not seen
        const inset = /^inset\(([^)]*)\)/.exec(o.clipPath);
        if (inset) {
          const [t, rr, b, l] = (() => { const v = inset[1].split(/\s+/).map((x) => parseFloat(x) || 0); return [v[0], v[1] ?? v[0], v[2] ?? v[0], v[3] ?? v[1] ?? v[0]]; })();
          const cr = a.getBoundingClientRect();
          if (r.top < cr.top + t - 1 || r.bottom > cr.bottom - b + 1 || r.left < cr.left + l - 1 || r.right > cr.right - rr + 1) { clipped = true; break; }
        }
        if (o.overflow === 'visible' && o.overflowY === 'visible') continue;
        const ar = a.getBoundingClientRect();
        // In the fade at the bottom edge of a list with more rows below (Autocomplete): pale until it is
        // scrolled up. Only that strip, and only while the list can scroll on
        const fade = /^linear-gradient\((?!to )[^%]*calc\(100% - ([\d.]+)px\), rgba\(0, 0, 0, 0\)\)$/.exec(o.maskImage);
        if (fade && a.scrollTop + a.clientHeight < a.scrollHeight - 1 && r.bottom > ar.bottom - parseFloat(fade[1])) { clipped = true; break; }
        // Scrolled out of view, or sideways out of a clipping box
        if (r.top < ar.top - 1 || r.bottom > ar.bottom + 1 || r.left < ar.left - 1 || r.right > ar.right + 1) { clipped = true; break; }
      }
      if (clipped) continue;
      const tid = el.closest('[data-testid]')?.getAttribute('data-testid') ?? '';
      out.push({ text: n.textContent.trim().slice(0, 40), x: r.left, y: r.top, w: r.width, h: r.height, selector: `${tid} ${el.tagName.toLowerCase()}` });
      measured.push(n);
    }
    // Kept to check, after the screenshots, that every text is still where it was measured (#1470)
    (window as unknown as { __sweepNodes?: Node[] }).__sweepNodes = measured;
    return out;
  }, root);
  if (!boxes.length) return [];
  await page.evaluate((css) => {
    const s = document.createElement('style');
    s.dataset.sweepStill = '';
    s.textContent = css;
    document.head.append(s);
  }, STILL_CSS);
  const shown = await page.screenshot({ animations: 'disabled', caret: 'hide', scale: 'css' });
  await page.evaluate(() => {
    const s = document.createElement('style');
    s.dataset.sweep = 'hide';
    s.textContent = '*{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;caret-color:transparent!important}';
    document.head.append(s);
  });
  const hidden = await page.screenshot({ animations: 'disabled', caret: 'hide', scale: 'css' });
  await page.evaluate(() => document.querySelectorAll('style[data-sweep]').forEach((s) => s.remove()));
  // The same state again: a text whose pixels moved between `shown` and `again` changed while it was measured
  const again = await page.screenshot({ animations: 'disabled', caret: 'hide', scale: 'css' });
  // A text whose box moved since it was found (the header settling, a badge arriving) was sampled at
  // the wrong place: the pixels behind it were someone else's (#1470: the bell badge read as the
  // header's brown). Marked as moved, so measureText looks again.
  const shifted = await page.evaluate((before) => {
    const nodes = (window as unknown as { __sweepNodes?: Node[] }).__sweepNodes ?? [];
    return before.map((b, i) => {
      const n = nodes[i];
      if (!n || !n.isConnected) return true;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      return Math.abs(r.left - b.x) > 0.5 || Math.abs(r.top - b.y) > 0.5 || Math.abs(r.width - b.w) > 0.5 || Math.abs(r.height - b.h) > 0.5;
    });
  }, boxes);
  await page.evaluate(() => document.querySelectorAll('style[data-sweep-still]').forEach((s) => s.remove()));
  const result = await page.evaluate(async ({ a, b, c, boxes }) => {
    const load = async (b64: string) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, c.width, c.height);
    };
    const [A, B, C] = await Promise.all([load(a), load(b), load(c)]);
    const lin = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    const lum = (d: Uint8ClampedArray, i: number) => 0.2126 * lin(d[i]) + 0.7152 * lin(d[i + 1]) + 0.0722 * lin(d[i + 2]);
    const hex = (d: Uint8ClampedArray, i: number) => `#${[d[i], d[i + 1], d[i + 2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    return boxes.map((bx) => {
      const ratios: { r: number; i: number }[] = [];
      let moved = 0;
      for (let y = Math.max(0, Math.floor(bx.y)); y < Math.min(A.height, Math.ceil(bx.y + bx.h)); y++) {
        for (let x = Math.max(0, Math.floor(bx.x)); x < Math.min(A.width, Math.ceil(bx.x + bx.w)); x++) {
          const i = (y * A.width + x) * 4;
          if (Math.abs(A.data[i] - C.data[i]) + Math.abs(A.data[i + 1] - C.data[i + 1]) + Math.abs(A.data[i + 2] - C.data[i + 2]) >= 6) moved++;
          if (Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]) < 6) continue;
          const la = lum(A.data, i), lb = lum(B.data, i);
          ratios.push({ r: (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05), i });
        }
      }
      if (moved > 0) return { text: bx.text, ratio: 0, fg: '~', bg: '~', selector: bx.selector, unstable: true };
      if (!ratios.length) return { text: bx.text, ratio: 1, fg: '?', bg: '?', selector: bx.selector };
      ratios.sort((p, q) => q.r - p.r);
      // The glyph core: ignore the few strongest pixels (subpixel fringes), take the 5th percentile from the top
      const core = ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * 0.05))];
      return { text: bx.text, ratio: Math.round(core.r * 100) / 100, fg: hex(A.data, core.i), bg: hex(B.data, core.i), selector: bx.selector };
    });
  }, { a: shown.toString('base64'), b: hidden.toString('base64'), c: again.toString('base64'), boxes });
  return result.map((t, i) => (shifted[i] ? { ...t, ratio: 0, fg: '~', bg: '~', unstable: true } : t));
}

/**
 * Contrast of one element's text from its computed colours, deterministically: its `color` against
 * the nearest opaque background behind it, compositing any translucent backgrounds on the way up
 * (and the element's own opacity chain). For small, dense text (a 10px count badge) where a pixel
 * sample has too few glyph pixels to be stable (#1470). Colours go through a canvas, so
 * color-mix(), light-dark() and oklch() compare like plain colours. `of`: another colour of the element
 * that lies on the same background, such as its focus ring.
 */
export async function computedTextContrast(page: Page, selector: string, of: 'color' | 'outlineColor' = 'color'): Promise<{ ratio: number; fg: string; bg: string }> {
  return page.locator(selector).first().evaluate((el, of) => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const rgba = (css: string): [number, number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = 'rgba(0,0,0,0)';
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    const over = (top: [number, number, number, number], under: [number, number, number]): [number, number, number] =>
      [0, 1, 2].map((k) => top[k] * top[3] + under[k] * (1 - top[3])) as [number, number, number];
    // Backgrounds from the element up, until one is opaque (the page's canvas is white otherwise)
    const layers: [number, number, number, number][] = [];
    for (let a: Element | null = el; a; a = a.parentElement) {
      const bg = rgba(getComputedStyle(a).backgroundColor);
      if (bg[3] > 0) layers.push(bg);
      if (bg[3] >= 1) break;
    }
    let bg: [number, number, number] = [255, 255, 255];
    for (const layer of layers.reverse()) bg = over(layer, bg);
    let opacity = 1;
    for (let a: Element | null = el; a; a = a.parentElement) opacity *= Number(getComputedStyle(a).opacity);
    const fgColor = rgba(getComputedStyle(el)[of]);
    const fg = over([fgColor[0], fgColor[1], fgColor[2], fgColor[3] * opacity], bg);
    const lin = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    const lum = (c: number[]) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    const [hi, lo] = [lum(fg), lum(bg)].sort((p, q) => q - p);
    const hex = (c: number[]) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
    return { ratio: Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100, fg: hex(fg), bg: hex(bg) };
  }, of);
}

/** Waits until an element's box holds still for two animation frames (it has rendered and settled). */
export async function waitForStillBox(page: Page, selector: string, timeout = 10_000): Promise<void> {
  const box = () =>
    page.locator(selector).first().evaluate(
      (el) =>
        new Promise<string>((resolve) => {
          const at = () => JSON.stringify(el.getBoundingClientRect());
          const a = at();
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(a === at() ? a : '')));
        }),
    );
  await expect.poll(async () => (await box()) !== '', { timeout, message: `${selector} never held still` }).toBe(true);
}

/**
 * The menu's lines against its own background (docs/design/NAV.md): the lowest contrast among its
 * separators (`.aun-menu-sep`) and the contrast of its outer border. Colours are read back through a
 * canvas, so color-mix() / light-dark() results compare like plain colours.
 */
export async function menuLineContrast(page: Page, root: string): Promise<{ separators: number; edge: number; count: number }> {
  return page.evaluate((sel) => {
    const menu = document.querySelector(sel) as HTMLElement | null;
    if (!menu) return { separators: 0, edge: 0, count: 0 };
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const rgb = (css: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000';
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
    };
    const lum = (c: number[]) => {
      const [r, g, b] = c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a: string, b: string) => {
      const [x, y] = [lum(rgb(a)), lum(rgb(b))].sort((p, q) => q - p);
      return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100;
    };
    const bg = getComputedStyle(menu).backgroundColor;
    const seps = Array.from(menu.querySelectorAll<HTMLElement>('.aun-menu-sep')).filter((s) => s.getClientRects().length);
    const separators = seps.length ? Math.min(...seps.map((s) => ratio(getComputedStyle(s).borderBlockStartColor, bg))) : 0;
    return { separators, edge: ratio(getComputedStyle(menu).borderBlockStartColor, bg), count: seps.length };
  }, root);
}
