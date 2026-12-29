/** Studio → Site settings (SS16): the checklist, the home page pick, SEO validation in words, the page menu kind. */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SITE_THEME_CHOICES, SITE_TIER_SEEDS } from '@al-ummah/shared-types';
import { saveSiteSettings } from '@/lib/studio/site-client';
import { SiteSettingsEditor } from '../SiteSettingsEditor';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', locale: 'en', isRTL: false }),
}));
jest.mock('@/lib/studio/site-client', () => ({ saveSiteSettings: jest.fn(), previewSiteSettings: jest.fn(), uploadSiteImage: jest.fn() }));

const site = {
  schemaVersion: 1,
  channelId: 'ch1',
  slug: 'scholar',
  status: 'live',
  tier: 'white-label',
  limits: SITE_TIER_SEEDS['white-label'].limits,
  themeRef: `${SITE_THEME_CHOICES[0].id}@${SITE_THEME_CHOICES[0].version}`,
  name: {},
  logoUrl: 'https://images.alummahnow.net/logo.png',
  faviconUrl: null,
  locales: ['en', 'ar'],
  navigation: [],
  about: {},
  hosts: [{ host: 'scholar.alummahnow.org', kind: 'subdomain', primary: true }],
  redirectHosts: [],
  pages: [{ id: 'pg_0123456789abcdef', slug: 'about-us', title: { en: 'About us' }, status: 'published', updatedAt: '2026-11-13T00:00:00Z' }],
  configVersion: 1,
  grantedAt: '',
  grantedBy: '',
  updatedAt: '',
  updatedBy: '',
} as never;

describe('SiteSettingsEditor', () => {
  it('says when the site shows the channel design, with a link to edit it (wiki AUN-CHANNEL-DESIGN §11)', () => {
    const { rerender } = render(<SiteSettingsEditor locale="en" channelId="ch1" channelName="Scholar" initial={{ site, etag: 'e1', primaryHost: 'scholar.alummahnow.org', themes: [] }} />);
    expect(screen.queryByTestId('studio-site-uses-channel-design')).toBeNull();
    rerender(<SiteSettingsEditor key="b" locale="en" channelId="ch1" channelName="Scholar" initial={{ site, etag: 'e1', primaryHost: 'scholar.alummahnow.org', themes: [], usesChannelDesign: true }} />);
    const note = screen.getByTestId('studio-site-uses-channel-design');
    expect(note).toHaveTextContent('Your site uses your channel design');
    expect(note.querySelector('a')).toHaveAttribute('href', '/en/studio/ch1/customisation/design');
  });

  it('keeps the page title token in order, and takes it without the direction marks of the hint', () => {
    render(<SiteSettingsEditor locale="en" channelId="ch1" channelName="Scholar" initial={{ site, etag: 'e1', primaryHost: 'scholar.alummahnow.org', themes: [] }} />);
    const title = screen.getByTestId('studio-site-seo-title');
    expect(title).toHaveAttribute('placeholder', '\u2066%s\u2069 · …');
    fireEvent.change(title, { target: { value: '\u2066%s\u2069 · Scholar' } });
    expect(title).toHaveValue('%s · Scholar');
  });

  it('shows the checklist, offers pages for the home and the menu, and explains a bad title template', () => {
    render(<SiteSettingsEditor locale="en" channelId="ch1" channelName="Scholar" initial={{ site, etag: 'e1', primaryHost: 'scholar.alummahnow.org', themes: [] }} />);
    const items = screen.getByTestId('studio-site-overview').querySelectorAll('li');
    expect(items[0]).toHaveAttribute('data-done', 'true'); // logo
    expect(items[1]).toHaveAttribute('data-done', 'false'); // about
    expect(items[2]).toHaveAttribute('data-done', 'true'); // a page
    fireEvent.change(screen.getByTestId('studio-site-home-page'), { target: { value: 'pg_0123456789abcdef' } });
    expect(screen.getByTestId('studio-site-save')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('studio-site-nav-add'));
    const kind = screen.getAllByTestId('studio-site-nav-item').at(-1)!.querySelector('select')!;
    fireEvent.change(kind, { target: { value: 'page' } });
    expect(screen.getByTestId('studio-site-nav-page')).toHaveValue('pg_0123456789abcdef');
    fireEvent.change(screen.getByTestId('studio-site-seo-title'), { target: { value: 'No placeholder' } });
    expect(screen.getByTestId('studio-site-message')).toHaveTextContent('the title needs %s');
    expect(screen.getByTestId('studio-site-save')).toBeDisabled();
  });

  it('offers the videos this channel joined only while collaborations are on, and saves the choice', async () => {
    const initial = { site, etag: 'e1', primaryHost: 'scholar.alummahnow.org', themes: [] };
    const { rerender } = render(<SiteSettingsEditor locale="en" channelId="ch1" channelName="Scholar" initial={initial} />);
    expect(screen.queryByRole('switch', { name: 'Show joined videos' })).toBeNull();
    rerender(<SiteSettingsEditor key="b" locale="en" channelId="ch1" channelName="Scholar" initial={initial} collaborations />);
    const choice = screen.getByRole('switch', { name: 'Show joined videos' });
    expect(choice).not.toBeChecked();
    fireEvent.click(choice);
    jest.mocked(saveSiteSettings).mockResolvedValue({ ok: true, data: { site: { ...(site as object), showCollaborations: true } as never, etag: 'e2' } });
    fireEvent.click(screen.getByTestId('studio-site-save'));
    await waitFor(() => expect(saveSiteSettings).toHaveBeenCalledWith('ch1', expect.objectContaining({ showCollaborations: true }), 'e1'));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Show joined videos' })).toBeChecked());
  });
});
