/**
 * Share card pre-render (handlers/share-card.ts): a changed channel's cards (English and the mirrored
 * Arabic one) are asked of the web's /og route with X-Share-Card-Warm, done when the route made,
 * found or had nothing to make them; a card that could not be made throws, so the queue retries.
 */
import { warmChannelShareCards } from '../handlers/share-card';

const log = { debug: jest.fn(), warn: jest.fn() };
const card = (state: string | null, status = 200) => new Response(new Uint8Array([0xff, 0xd8]), { status, headers: state ? { 'x-share-card': state } : {} });

describe('warmChannelShareCards', () => {
  it('asks for the English and Arabic cards with the warm header; done when made or stored', async () => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(card('made')).mockResolvedValueOnce(card('stored'));
    await expect(warmChannelShareCards({ SITE_ORIGIN: 'https://videos.stage.alummahnow.net/' }, 'ch_1', log, fetchImpl)).resolves.toBe('done');
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
      'https://videos.stage.alummahnow.net/og/c/ch_1.jpg',
      'https://videos.stage.alummahnow.net/og/c/ch_1.jpg?lang=ar',
    ]);
    expect(fetchImpl.mock.calls[0][1].headers['X-Share-Card-Warm']).toBe('1');
  });

  it('a channel without pictures (site card) is done; a channel that is not public (404) is done', async () => {
    await expect(warmChannelShareCards({ SITE_ORIGIN: 'https://v.example' }, 'ch_1', log, jest.fn().mockResolvedValue(card('site')))).resolves.toBe('done');
    const notPublic = jest.fn().mockResolvedValue(card(null, 404));
    await expect(warmChannelShareCards({ SITE_ORIGIN: 'https://v.example' }, 'ch_1', log, notPublic)).resolves.toBe('done');
    expect(notPublic).toHaveBeenCalledTimes(1);
  });

  it('throws (the queue retries, then the DLQ and the Errors page) when the card could not be made or the site fails', async () => {
    await expect(warmChannelShareCards({ SITE_ORIGIN: 'https://v.example' }, 'ch_1', log, jest.fn().mockResolvedValue(card('fallback')))).rejects.toThrow(/fallback/);
    // the banner (or avatar) did not load: the card was not kept, so retry until it does
    await expect(warmChannelShareCards({ SITE_ORIGIN: 'https://v.example' }, 'ch_1', log, jest.fn().mockResolvedValue(card('partial')))).rejects.toThrow(/partial/);
    await expect(warmChannelShareCards({ SITE_ORIGIN: 'https://v.example' }, 'ch_1', log, jest.fn().mockResolvedValue(card(null, 503)))).rejects.toThrow(/503/);
    await expect(warmChannelShareCards({ SITE_ORIGIN: 'https://v.example' }, 'ch_1', log, jest.fn().mockRejectedValue(new Error('timeout')))).rejects.toThrow('timeout');
  });

  it('nothing without SITE_ORIGIN or with a bad channel id', async () => {
    const fetchImpl = jest.fn();
    await expect(warmChannelShareCards({}, 'ch_1', log, fetchImpl)).resolves.toBe('skipped');
    await expect(warmChannelShareCards({ SITE_ORIGIN: 'https://v.example' }, '../x', log, fetchImpl)).resolves.toBe('skipped');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
