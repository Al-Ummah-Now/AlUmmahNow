/**
 * Studio Design preview (wiki AUN-CHANNEL-DESIGN §9): an installed theme's package is read from this
 * site's own theme-packages proxy, never from admin-api directly (the page's CSP connect-src has no
 * admin-api, so a cross-origin read was blocked and the preview stayed empty).
 */
import React from 'react';
import { act, render } from '@testing-library/react';
import { DEFAULT_CHANNEL_DESIGN, DESIGN_STUDIO_EN, type ChannelDesignThemeOption } from '@al-ummah/shared-types';
import { DesignPreview } from '../design/DesignPreview';

const INSTALLED: ChannelDesignThemeOption = {
  ref: 'my-theme@1.0.1', id: 'my-theme', version: '1.0.1', name: { en: 'Mine', ar: 'لي' }, kind: 'look', builtIn: false,
  css: 'https://admin-api.test/public/themes/my-theme/1.0.1/theme.css',
};

describe('DesignPreview', () => {
  const realFetch = global.fetch;
  let calls: string[];
  beforeEach(() => {
    calls = [];
    global.fetch = jest.fn(async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response('null', { headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
  });
  afterAll(() => { global.fetch = realFetch; });
  /** Renders and lets the theme library's import and the package read settle */
  const settle = async (ui: React.ReactElement) => act(async () => { render(ui); await new Promise((r) => setTimeout(r, 50)); });

  it("reads an installed theme's theme.json from the same-origin proxy", async () => {
    await settle(<DesignPreview draft={DEFAULT_CHANNEL_DESIGN} theme={INSTALLED} channelName="Noor" text={DESIGN_STUDIO_EN} lang="en" />);
    expect(calls).toEqual(['/api/theme-packages/my-theme/1.0.1/theme.json']);
    expect(calls.some((u) => u.includes('admin-api.test'))).toBe(false);
  });

  it('reads nothing for a built-in theme', async () => {
    await settle(<DesignPreview draft={DEFAULT_CHANNEL_DESIGN} theme={{ ...INSTALLED, ref: 'nahas@1.0.0', id: 'nahas', version: '1.0.0', builtIn: true, css: null }} channelName="Noor" text={DESIGN_STUDIO_EN} lang="en" />);
    expect(calls).toEqual([]);
  });
});
