/** The ad on Home and on the video page: when it is asked for, what it shows, and how it goes (wiki AUN-ADS §3, §5). */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AdItem } from '@al-ummah/shared-types';
import { forgetHiddenAds, readHiddenAds } from '@/lib/ads/hidden';

let features: { ready: boolean; features: { ads: boolean } };
let lang = 'en';
let inside = false;
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => features }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ lang, isRTL: lang === 'ar', t: {} }) }));
jest.mock('@/lib/ads/inside-app', () => ({ isInsideApp: () => inside }));
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { HomeAd, useWatchAd, WatchAd } from '../AdSlot';

const ad = (n: number): AdItem => ({
  id: `adc_${String(n).padStart(32, '0')}`,
  sponsor: { name: 'Dalw Water Trust', kind: 'sponsor' },
  paidBy: null,
  headline: `Clean water ${n}`,
  body: null,
  image: { url: 'https://images.test/ads/well.jpg', alt: 'A stone well' },
  link: { url: 'https://dalw.example/wells', domain: 'dalw.example' },
  weight: 1,
  startsAt: '2020-01-01T05:00:00.000Z',
  endsAt: '2099-01-01T05:00:00.000Z',
});
const serve = (ads: AdItem[]) => {
  global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true, version: 1, ads }) });
};
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 350)); });

function Watch({ video }: { video: { id: string; adsAllowed?: boolean } | null }) {
  const page = useWatchAd(video);
  return video && <WatchAd page={page} videoId={video.id} />;
}

beforeEach(() => {
  features = { ready: true, features: { ads: true } };
  lang = 'en';
  inside = false;
  forgetHiddenAds();
  serve([ad(1)]);
});

describe('the card', () => {
  it('is a named region: label, sponsor, headline, picture, and only the domain leaves the site', async () => {
    render(<HomeAd />);
    const card = await screen.findByRole('complementary', { name: 'Ad from Dalw Water Trust' });
    expect(card.textContent).toMatch(/^AdDalw Water TrustClean water 1Open dalw\.example/);
    expect(screen.getByRole('img', { name: 'A stone well' })).toHaveAttribute('src', 'https://images.test/ads/well.jpg');
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', 'https://dalw.example/wells');
    expect(links[0]).toHaveAttribute('target', '_blank');
    expect(links[0]).toHaveAttribute('rel', 'sponsored noopener noreferrer');
    expect(document.body).toHaveFocus();
  });

  it('About this ad opens from the menu', async () => {
    render(<HomeAd />);
    fireEvent.click(await screen.findByTestId('ad-menu'));
    fireEvent.click(screen.getByTestId('ad-about'));
    expect(await screen.findByRole('dialog', { name: 'About this ad' })).toHaveTextContent('It paid for this ad.');
  });

  it('Hide takes it away, keeps its id on the device and sends nothing', async () => {
    render(<HomeAd />);
    fireEvent.click(await screen.findByTestId('ad-menu'));
    fireEvent.click(screen.getByTestId('ad-hide'));
    await waitFor(() => expect(screen.queryByTestId('ad-card')).toBeNull());
    expect(screen.getByTestId('home-ad')).not.toBeVisible();
    expect(readHiddenAds()).toEqual([ad(1).id]);
    await settle();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('Report this ad sends the ad and its place, and then offers to hide it', async () => {
    render(<HomeAd />);
    fireEvent.click(await screen.findByTestId('ad-menu'));
    fireEvent.click(screen.getByTestId('ad-report'));
    const dialog = await screen.findByRole('dialog', { name: 'Report this ad' });
    fireEvent.click(within(dialog).getByLabelText('Misleading or a scam'));
    (global.fetch as jest.Mock).mockResolvedValue({ status: 201 });
    fireEvent.click(within(dialog).getByTestId('ad-report-send'));
    expect(await within(dialog).findByRole('status')).toHaveTextContent('Report sent.');
    const [url, init] = (global.fetch as jest.Mock).mock.calls.at(-1);
    expect([url, JSON.parse(init.body)]).toEqual(['/api/report', { entityType: 'ad', entityId: ad(1).id, reason: 'misleading', details: '', surface: 'home', website: '' }]);
    fireEvent.click(within(dialog).getByTestId('ad-report-hide'));
    await waitFor(() => expect(screen.queryByTestId('ad-card')).toBeNull());
    expect(readHiddenAds()).toEqual([ad(1).id]);
  });

  it('a hidden ad is not picked again', async () => {
    localStorage.setItem('aun:hidden-ads:v1', JSON.stringify([ad(1).id]));
    serve([ad(1), ad(2)]);
    render(<HomeAd />);
    expect(await screen.findByText('Clean water 2')).toBeInTheDocument();
  });

  it('asks in the language of the page', async () => {
    lang = 'ar';
    render(<HomeAd />);
    expect(await screen.findByRole('complementary', { name: 'إعلان من Dalw Water Trust' })).toBeInTheDocument();
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toContain('lang=ar');
  });
});

describe('no ad, and nothing asked', () => {
  it.each([
    ['the features are not known yet', () => { features = { ready: false, features: { ads: false } }; }],
    ['this person gets none (a paying member, or the switch)', () => { features = { ready: true, features: { ads: false } }; }],
    ['the website is open inside one of our apps', () => { inside = true; }],
  ])('%s', async (_name, arrange) => {
    arrange();
    render(<><HomeAd /><Watch video={{ id: 'v1', adsAllowed: true }} /></>);
    await settle();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(screen.getByTestId('home-ad')).not.toBeVisible();
    expect(screen.getByTestId('watch-ad')).not.toBeVisible();
  });

  it('a device without a connection', async () => {
    const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    render(<HomeAd />);
    await settle();
    expect(global.fetch).not.toHaveBeenCalled();
    online.mockRestore();
  });

  it.each([[{ id: 'v1' }], [{ id: 'v1', adsAllowed: false }], [null]])('a video that may not have one: %j', async (video) => {
    render(<Watch video={video} />);
    await settle();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('the video page', () => {
  it('keeps the place from the start, and leaves no empty box when there is no ad', async () => {
    serve([]);
    render(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    expect(screen.getByTestId('ad-place')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('ad-place')).toBeNull());
    expect(screen.queryByTestId('ad-card')).toBeNull();
  });

  it('the next video is another opening, and one that may not have an ad loses it at once', async () => {
    const { rerender } = render(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    await screen.findByText('Clean water 1');
    serve([ad(2)]);
    rerender(<Watch video={{ id: 'v2', adsAllowed: true }} />);
    expect(screen.queryByText('Clean water 1')).toBeNull();
    await screen.findByText('Clean water 2');
    rerender(<Watch video={{ id: 'v3', adsAllowed: false }} />);
    expect(screen.queryByTestId('ad-card')).toBeNull();
  });

  it('drawn again, the ad stays the same and is not asked for twice', async () => {
    const { rerender } = render(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    await screen.findByTestId('ad-card');
    rerender(<Watch video={{ id: 'v1', adsAllowed: true }} />);
    await settle();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
