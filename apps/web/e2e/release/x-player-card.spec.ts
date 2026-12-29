/**
 * Two URLs for one video on X (2026-12-15, owner: videos play inline in X posts, but X direct messages
 * show video links badly, and X keeps one card per URL):
 *
 *   - the plain watch / Shorts page (copy link, short link, every other app): X's large image card,
 *     which DMs show
 *   - its `?card=player` variant, which "Share to X" posts: X's player card (twitter:player on our
 *     /embed/v page at the video's ratio, the same twitter:image as the fallback), while canonical,
 *     og:url and og:image stay the plain page's
 *
 * Fetched as Twitterbot. The embed page must be framable by X. A Short's /video/{id}?card=player goes
 * to /shorts/{id} keeping the variant, and a short link passes `card=player` on. This spec's own
 * videos (own-videos.ts), deleted afterwards.
 */
import { test, expect } from '@playwright/test';
import { target } from './targets';
import { useOwnVideos } from './own-videos';
import { expectOwnOgUrl } from './og-url';

const own = useOwnVideos(test);
test.use({ trace: 'off', video: 'off' });

const TWITTERBOT = 'Twitterbot/1.0';

const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** The head's meta tags by property or name (first value wins), and the canonical link. */
async function head(url: string): Promise<{ status: number; tags: Map<string, string>; canonical: string | null }> {
  const res = await fetch(url, { headers: { 'User-Agent': TWITTERBOT } });
  const html = await res.text();
  const part = html.slice(0, html.indexOf('</head>') > 0 ? html.indexOf('</head>') : html.length);
  const tags = new Map<string, string>();
  for (const m of part.matchAll(/<meta\s([^>]*?)\/?>/gi)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z:-]+)="([^"]*)"/g)) attrs[a[1].toLowerCase()] = decode(a[2]);
    const key = attrs.property || attrs.name;
    if (key && attrs.content !== undefined && !tags.has(key)) tags.set(key, attrs.content);
  }
  const canonical = /<link\s[^>]*rel="canonical"[^>]*href="([^"]+)"/i.exec(part)?.[1] ?? null;
  return { status: res.status, tags, canonical: canonical && decode(canonical) };
}

test.describe('X: the plain link keeps the large card, "Share to X" gets the player card', () => {
  test('a video: two cards, one page', async () => {
    const t = target();
    const video = await own('landscape');
    const page = `${t.web}/en/video/${video.id}`;
    const plain = await head(page);
    const player = await head(`${page}?card=player`);
    expect(plain.status).toBe(200);
    expect(player.status).toBe(200);

    expect(plain.tags.get('twitter:card'), 'plain link: the large image card (X DMs show it)').toBe('summary_large_image');
    expect(plain.tags.has('twitter:player'), 'plain link: no player').toBe(false);

    expect(player.tags.get('twitter:card'), '?card=player: the player card').toBe('player');
    const embed = player.tags.get('twitter:player') ?? '';
    expect(embed, 'the embed, starting muted when X loads it').toBe(`${t.web}/embed/v/${video.id}?autoplay=1`);
    expect(Number(player.tags.get('twitter:player:width'))).toBe(1280);
    expect(Number(player.tags.get('twitter:player:height'))).toBeGreaterThan(0);
    expect(player.tags.get('twitter:image'), 'the same twitter:image, X\'s fallback').toBe(plain.tags.get('twitter:image'));
    // The stream: the public R2 MP4, else our stable /media/v/<id>.mp4 (a redirect to the file that plays now)
    const stream = player.tags.get('twitter:player:stream') ?? '';
    expect(player.tags.get('twitter:player:stream:content_type')).toBe('video/mp4');
    if (!/\/pub\/.+\.mp4$/.test(stream)) {
      expect(stream, 'stream: the stable MP4 on our domain').toBe(`${t.web}/media/v/${video.id}.mp4`);
      const media = await fetch(stream, { headers: { 'User-Agent': TWITTERBOT }, redirect: 'manual' });
      // 302 to the R2 or freshly signed Bunny MP4; 404 while the MP4 is still being made
      expect([302, 404], 'the stable MP4 redirects or is not made yet').toContain(media.status);
      if (media.status === 302) expect(media.headers.get('location') ?? '').toMatch(/\.mp4(\?|$)/);
      expect(media.headers.get('cache-control') ?? '').toMatch(/max-age=\d+/);
    }

    // One page for search and analytics: canonical, og:url and og:image are the plain page's
    expect(player.canonical).toBe(plain.canonical);
    expect(player.tags.get('og:url')).toBe(plain.tags.get('og:url'));
    expect(player.tags.get('og:url')).not.toContain('card=');
    expect(player.tags.get('og:image')).toBe(plain.tags.get('og:image'));
    await expectOwnOgUrl(`/video/${video.id}`);

    // X frames the player: no X-Frame-Options, frame-ancestors open
    const frame = await fetch(embed, { headers: { 'User-Agent': TWITTERBOT } });
    expect(frame.status).toBe(200);
    expect(frame.headers.get('x-frame-options')).toBeNull();
    const csp = frame.headers.get('content-security-policy') ?? '';
    if (/frame-ancestors/.test(csp)) expect(csp).toMatch(/frame-ancestors[^;]*(\*|x\.com)/);

    // A short link carries the variant on
    const short = await fetch(`${t.shortLinks}/v/${video.id}?card=player`, { redirect: 'manual', headers: { 'User-Agent': TWITTERBOT } });
    expect(short.status).toBeGreaterThanOrEqual(300);
    expect(short.status).toBeLessThan(400);
    expect(short.headers.get('location') ?? '').toContain('card=player');
  });

  test('a Short: /video/{id}?card=player lands on /shorts/{id}?card=player with a 9:16 player', async () => {
    const t = target();
    const short = await own('vertical');
    const res = await fetch(`${t.web}/en/video/${short.id}?card=player`, { redirect: 'manual', headers: { 'User-Agent': TWITTERBOT } });
    expect(res.status).toBe(308);
    expect(res.headers.get('location') ?? '').toMatch(new RegExp(`/en/shorts/${short.id}\\?card=player$`));

    const plain = await head(`${t.web}/en/shorts/${short.id}`);
    const player = await head(`${t.web}/en/shorts/${short.id}?card=player`);
    expect(plain.tags.get('twitter:card')).toBe('summary_large_image');
    expect(player.tags.get('twitter:card')).toBe('player');
    const width = Number(player.tags.get('twitter:player:width'));
    const height = Number(player.tags.get('twitter:player:height'));
    expect(height).toBe(720);
    expect(width, 'a tall player box').toBeLessThan(height);
    expect(player.tags.get('twitter:image')).toBe(plain.tags.get('twitter:image'));
    expect(player.canonical).toBe(plain.canonical);
    await expectOwnOgUrl(`/shorts/${short.id}`);
  });
});
