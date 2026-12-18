/**
 * Share card pre-render (link previews, 2026-12-15): when a channel changes (avatar, banner, design,
 * name), its 1200x630 share cards are made now, not by the first WhatsApp, X or Telegram fetch.
 * Those fetchers give up after a few seconds, and a card made on first fetch (channel read, avatar
 * and banner download, Images transforms) can take longer: the preview then had no image, and the
 * app kept that for days.
 *
 * GET {SITE_ORIGIN}/og/c/<channelId>.jpg and ?lang=ar (the mirrored Arabic card) with
 * `X-Share-Card-Warm: 1`: the web route skips its edge cache and makes the card into R2 when it is
 * not there yet (apps/web/src/app/og/[kind]/[file]/route.ts). Its `X-Share-Card` answer says what
 * happened: `stored` / `made` / `site` (nothing to make) are done; `partial` (the channel's banner or
 * avatar did not load, as when it was just uploaded: the card was not kept), `fallback` (a card was due
 * but could not be made) and any 5xx throw, so the queue retries with backoff, then the DLQ and the
 * admin Errors page. A 404 (the channel is not public, or was deleted) is done: there is no card to make.
 */

export interface ShareCardEnv {
  /** The videos site (https://videos.alummahnow.net and the stage/QA hosts); unset = no pre-render */
  SITE_ORIGIN?: string;
}

interface Log {
  debug: (msg: string, data?: unknown) => void;
  warn: (msg: string, data?: unknown) => void;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const TIMEOUT_MS = 20_000;
const DONE = new Set(['stored', 'made', 'site']);

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Pre-renders a channel's cards; throws when one could not be made (the queue retries). */
export async function warmChannelShareCards(env: ShareCardEnv, channelId: string, log: Log, fetchImpl: FetchLike = fetch): Promise<'skipped' | 'done'> {
  const origin = (env.SITE_ORIGIN || '').replace(/\/+$/, '');
  if (!origin || !/^https?:\/\//.test(origin) || !ID.test(channelId)) return 'skipped';
  for (const query of ['', '?lang=ar']) {
    const url = `${origin}/og/c/${encodeURIComponent(channelId)}.jpg${query}`;
    const res = await fetchImpl(url, {
      headers: { 'X-Share-Card-Warm': '1', Accept: 'image/jpeg', 'User-Agent': 'AlUmmahNow-processor/share-card' },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // Drain the body: the card itself is not needed here
    await res.arrayBuffer().catch(() => undefined);
    if (res.status === 404) {
      log.debug('[ShareCard] Channel not public, nothing to pre-render', { channelId });
      return 'done';
    }
    const state = res.headers.get('x-share-card') || '';
    if (!res.ok || !DONE.has(state)) {
      throw new Error(`Share card pre-render failed for channel ${channelId}${query}: ${res.status} ${state || 'no state'}`);
    }
  }
  log.debug('[ShareCard] Channel cards pre-rendered', { channelId });
  return 'done';
}
