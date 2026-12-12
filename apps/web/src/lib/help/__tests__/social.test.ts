import { HELP_AR, HELP_EN, STUDIO_AR, STUDIO_EN, type SocialNetwork } from '@al-ummah/shared-types';
import { helpForNetworks } from '../social';
import { getHelpNetworks } from '../social-server';

const text = (h: typeof HELP_EN) => JSON.stringify(h.topics.social);
const en = (networks: SocialNetwork[]) => helpForNetworks(HELP_EN, networks, STUDIO_EN.social.networks, 'en');

describe('Help names only the social networks that are on', () => {
  it('lists the networks a creator can connect, and no other', () => {
    const h = en(['telegram', 'mastodon']);
    const autoPost = h.topics.social.sections.find((s) => s.id === 'auto-post')!;
    expect(JSON.stringify(autoPost)).toContain('connect Telegram or Mastodon');
    expect(JSON.stringify(autoPost)).not.toMatch(/\bX\b|Bluesky|\{networks\}/);
    expect(JSON.stringify(autoPost)).toContain('For Telegram');
  });

  it('drops the Telegram line while Telegram is off', () => {
    expect(text(en(['mastodon']))).not.toContain('For Telegram');
  });

  it('with no network on, the auto-post section is gone and no network is named', () => {
    const h = en([]);
    expect(h.topics.social.sections.map((s) => s.id)).not.toContain('auto-post');
    expect(h.topics.social.summary).not.toMatch(/\bX\b|Telegram|Bluesky|Mastodon/);
  });

  it('Arabic joins the names the Arabic way, in Arabic', () => {
    const h = helpForNetworks(HELP_AR, ['telegram', 'bluesky', 'mastodon'], STUDIO_AR.social.networks, 'ar');
    expect(text(h)).toContain('تيليجرام أو Bluesky أو ماستودون');
  });

  it('leaves the other topics alone', () => {
    expect(en([]).topics.start).toBe(HELP_EN.topics.start);
  });
});

describe('getHelpNetworks', () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });

  it('reads the current public network list and keeps supported networks', async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const response = (networks: unknown[], policy: string, age = '0') => ({
      ok: true, headers: new Headers({ 'cache-control': policy, age }), json: async () => ({ networks }),
    });
    global.fetch = jest.fn()
      .mockResolvedValueOnce(response(['telegram', 'unknown'], 'public, max-age=300', '299'))
      .mockResolvedValueOnce(response([], 'no-store'))
      .mockResolvedValueOnce(response(['mastodon'], 'public, max-age=300'));
    expect(await getHelpNetworks()).toEqual(['telegram']);
    expect(await getHelpNetworks()).toEqual(['telegram']);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 1000);
    expect(await getHelpNetworks()).toEqual([]);
    expect(await getHelpNetworks()).toEqual(['mastodon']);
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(global.fetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/social\/networks$/), { cache: 'no-store', credentials: 'omit' });
  });
});
