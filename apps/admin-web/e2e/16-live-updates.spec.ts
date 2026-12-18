/**
 * Live admin pages over WebSockets (docs/admin/LIVE_OPS.md Part B), on the
 * local stack: the page's socket authenticates and subscribes to its admin
 * topic; an update published to the realtime worker's /broadcast (as a
 * producer does) re-renders the page without a reload; a moderator follows
 * the moderation queues but is refused admin-only topics; the token route
 * refuses cross-site reads.
 *
 * Needs the realtime worker of the stack (REALTIME_URL, default
 * http://127.0.0.1:3087) and its internal key (INTERNAL_API_KEY).
 */
import type { Page, WebSocket } from '@playwright/test';
import { test, expect } from './support/fixtures';
import { ADMIN_WEB_URL, storageStatePath } from './support/env';

const REALTIME_URL = (process.env.REALTIME_URL || 'http://127.0.0.1:3087').replace(/\/$/, '');
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'dev-internal-api-key';
/**
 * Publishing to /broadcast needs the stack's realtime worker and its internal key. A deployed
 * target (QA) has neither on the runner, so the publish test runs only on a local stack (or
 * when REALTIME_URL and INTERNAL_API_KEY are given explicitly).
 */
const CAN_PUBLISH = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(ADMIN_WEB_URL) || (!!process.env.REALTIME_URL && !!process.env.INTERNAL_API_KEY);

/**
 * Opens `path` and resolves with the page's first realtime socket and the frames every realtime
 * socket of the page received. Listening starts before the navigation (the server's replies can
 * arrive before goto() returns) and follows reconnects (a new socket is the client's job, not a
 * failure); the update must still arrive without a page reload.
 */
async function openLive(page: Page, path: string): Promise<{ ws: WebSocket; frames: string[] }> {
  const frames: string[] = [];
  page.on('websocket', (ws) => {
    if (ws.url().endsWith('/ws')) ws.on('framereceived', (f) => frames.push(String(f.payload)));
  });
  const socket = page.waitForEvent('websocket', (ws) => ws.url().endsWith('/ws'));
  await page.goto(path);
  const ws = await socket;
  return { ws, frames };
}

interface Frame { type?: string; channel?: string; code?: string; data?: { events?: Array<{ key?: string }> } }

const received = (frames: string[], predicate: (msg: Frame) => boolean) =>
  frames.some((f) => {
    try {
      return predicate(JSON.parse(f) as Frame);
    } catch {
      return false;
    }
  });

async function publish(topic: string, events: Array<Record<string, unknown>>) {
  const channel = `admin:${topic}`;
  const res = await fetch(`${REALTIME_URL}/broadcast`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': INTERNAL_API_KEY },
    body: JSON.stringify({ items: [{ channel, message: { type: 'admin.update', channel, timestamp: Date.now(), data: { type: 'admin.update', topic, events } } }] }),
  });
  expect(res.status, 'realtime /broadcast').toBe(200);
}

test.describe('live admin pages (admin)', () => {
  test.use({ storageState: storageStatePath('superadmin') });

  test('the Jobs page subscribes to admin:jobs and re-renders on an update, without a reload', async ({ page }) => {
    test.skip(!CAN_PUBLISH, 'publishes through the local stack\'s realtime worker (REALTIME_URL + INTERNAL_API_KEY); not available against a deployed target');
    let tickets = 0;
    page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/realtime/token') tickets++; });
    const { frames } = await openLive(page, '/operations/jobs');
    await expect.poll(() => received(frames, (m) => m.type === 'subscribed' && m.channel === 'admin:jobs'), { timeout: 15_000 }).toBe(true);

    // A mark on this document: a full reload loses it. Not a count of 'framenavigated', which also
    // fires for the router's own history.replaceState after router.refresh()
    await page.evaluate(() => { (window as { liveSpecDocument?: boolean }).liveSpecDocument = true; });
    const refresh = page.waitForRequest((r) => new URL(r.url()).pathname === '/operations/jobs' && !!r.headers()['rsc'], { timeout: 10_000 });
    await publish('jobs', [{ kind: 'job', key: 'job:e2e-live', id: 'e2e-live', status: 'running' }]);
    await refresh;
    // The refresh and the frame event arrive in either order (the poll fallback may refresh first)
    // Anywhere in the update: the topic's coalescer merges what arrives within a second (other specs'
    // jobs publish here too), earlier events first
    await expect.poll(() => received(frames, (m) => m.type === 'admin.update' && !!m.data?.events?.some((e) => e.key === 'job:e2e-live')), { timeout: 10_000 }).toBe(true);
    expect(await page.evaluate(() => (window as { liveSpecDocument?: boolean }).liveSpecDocument), 'no full reload').toBe(true);
    // One ticket per socket and re-authentication: a loop (a 30-day token's re-auth timer overflowing,
    // v2026.11.19.3) asked hundreds of times a second
    expect(tickets, 'realtime ticket requests (a re-authentication loop asks hundreds of times)').toBeLessThanOrEqual(5);
  });

  test('the token route refuses cross-site reads and answers same-origin ones without caching', async ({ page, request }) => {
    const cross = await request.get(`${ADMIN_WEB_URL}/api/realtime/token`, { headers: { 'sec-fetch-site': 'cross-site' } });
    expect(cross.status()).toBe(403);
    await page.goto('/dashboard');
    const ticket = await page.evaluate(async () => {
      const res = await fetch('/api/realtime/token', { cache: 'no-store' });
      return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
    });
    expect(ticket.status).toBe(200);
    expect(ticket.cache).toContain('no-store');
    expect(ticket.body.url).toBeTruthy();
    expect(typeof ticket.body.token).toBe('string');
    // #230: short-lived single-use opaque ticket, never the OpenAuth JWT
    expect(ticket.body.token.startsWith('wst_')).toBe(true);
    expect(ticket.body.token.includes('.')).toBe(false);

    // Single-use: a second socket replaying the same ticket is rejected
    const replay = await page.evaluate(
      ({ url, token }) =>
        new Promise<{ first: string; second: string }>((resolve) => {
          const wsUrl = `${url.replace(/^http/, 'ws')}/ws`;
          const s1 = new WebSocket(wsUrl);
          s1.onopen = () => s1.send(JSON.stringify({ type: 'authenticate', token }));
          s1.onmessage = (e1) => {
            const m1 = JSON.parse(String(e1.data));
            if (m1.type !== 'authenticated' && m1.type !== 'error') return;
            s1.close();
            const s2 = new WebSocket(wsUrl);
            s2.onopen = () => s2.send(JSON.stringify({ type: 'authenticate', token }));
            s2.onmessage = (e2) => {
              const m2 = JSON.parse(String(e2.data));
              if (m2.type !== 'authenticated' && m2.type !== 'error') return;
              s2.close();
              resolve({ first: m1.type, second: m2.code ?? m2.type });
            };
          };
        }),
      { url: ticket.body.url as string, token: ticket.body.token as string },
    );
    expect(replay).toEqual({ first: 'authenticated', second: 'AUTH_FAILED' });
  });
});

test.describe('live admin pages (moderator)', () => {
  test.use({ storageState: storageStatePath('moderator') });

  test('a moderator follows the moderation queues but is refused admin-only topics', async ({ page }) => {
    const { frames } = await openLive(page, '/moderation');
    await expect.poll(() => received(frames, (m) => m.type === 'subscribed' && m.channel === 'admin:moderation'), { timeout: 15_000 }).toBe(true);
    // A socket opened by hand with the same token asks for an admin-only topic
    await page.evaluate(() => {
      return fetch('/api/realtime/token').then((r) => r.json()).then(({ url, token }) => new Promise<void>((resolve) => {
        const s = new WebSocket(url.replace(/^http/, 'ws') + '/ws');
        s.onopen = () => s.send(JSON.stringify({ type: 'authenticate', token }));
        s.onmessage = (e) => {
          const m = JSON.parse(String(e.data));
          if (m.type === 'authenticated') s.send(JSON.stringify({ type: 'subscribe', channel: 'admin:jobs' }));
          if (m.code === 'FORBIDDEN') {
            (window as unknown as { __forbidden: boolean }).__forbidden = true;
            s.close();
            resolve();
          }
        };
      }));
    });
    expect(await page.evaluate(() => (window as unknown as { __forbidden?: boolean }).__forbidden)).toBe(true);
  });
});
