/**
 * Studio Design preview (wiki AUN-CHANNEL-DESIGN §9): an installed theme's package is read from this
 * site's own theme-packages proxy, never from admin-api directly (the page's CSP connect-src has no
 * admin-api, so a cross-origin read was blocked and the preview stayed empty).
 */
import React from 'react';
import { act, render } from '@testing-library/react';
import { DEFAULT_CHANNEL_DESIGN, DESIGN_STUDIO_EN, type ChannelDesignThemeOption } from '@al-ummah/shared-types';
import { DesignPreview, useDesignDerivation } from '../design/DesignPreview';

// jsdom has no structuredClone (the theme packages copy with it)
globalThis.structuredClone ??= (<T,>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))) as typeof structuredClone;

function Preview({ draft = DEFAULT_CHANNEL_DESIGN, theme, images = [] }: { draft?: React.ComponentProps<typeof DesignPreview>['draft']; theme: ChannelDesignThemeOption; images?: React.ComponentProps<typeof DesignPreview>['images'] }) {
  const derived = useDesignDerivation(draft, theme);
  return <DesignPreview draft={draft} derived={derived} theme={theme} channelName="Noor" text={DESIGN_STUDIO_EN} lang="en" images={images} />;
}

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
    await settle(<Preview theme={INSTALLED} />);
    expect(calls).toEqual(['/api/theme-packages/my-theme/1.0.1/theme.json']);
    expect(calls.some((u) => u.includes('admin-api.test'))).toBe(false);
  });

  it('reads nothing for a built-in theme', async () => {
    await settle(<Preview theme={{ ...INSTALLED, ref: 'nahas@1.0.0', id: 'nahas', version: '1.0.0', builtIn: true, css: null }} />);
    expect(calls).toEqual([]);
  });

  it('paints the palette, the cards and the background image as the publish job derives them', async () => {
    const lantern = { ...INSTALLED, ref: 'lantern@1.0.0', id: 'lantern', version: '1.0.0', builtIn: true, css: null };
    const draft = {
      ...DEFAULT_CHANNEL_DESIGN, modes: 'dark' as const,
      palette: { dark: { background: '#101a24', surface: '#1b2a3a' } },
      style: { corners: 'sharp' as const, surfaces: 'solid' as const },
      backdrop: { dark: { imageId: 'img_courtyard01', fit: 'cover' as const, opacity: 0.6 } },
    };
    const images = [{ id: 'img_courtyard01', url: 'https://images.alummahnow.net/a.webp', alt: 'The courtyard', contentType: 'image/webp', bytes: 10, status: 'approved' as const, createdAt: '2026-12-09T00:00:00.000Z' }];
    const { getByTestId } = await (async () => { let r!: ReturnType<typeof render>; await act(async () => { r = render(<Preview draft={draft} theme={lantern} images={images} />); await new Promise((res) => setTimeout(res, 50)); }); return r; })();
    const card = getByTestId('design-preview-card-dark');
    expect(card.style.background).toMatch(/^(rgb|#)/);
    expect(card.style.borderRadius).not.toBe('0.75rem');
    const image = getByTestId('design-preview-image-dark');
    expect(image.style.backgroundImage).toContain('https://images.alummahnow.net/a.webp');
    // Lowered from 60% where text needed it: the note says the strength shown
    const shown = Number(image.style.opacity);
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThanOrEqual(0.6);
    expect(getByTestId('design-preview-image-note-dark')).toHaveTextContent(`${Math.round(shown * 100)}%`);
  });
});
