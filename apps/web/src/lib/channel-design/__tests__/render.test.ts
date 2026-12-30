/**
 * Channel design on the channel pages (wiki AUN-CHANNEL-DESIGN §6, §10): the channel's theme and mode
 * prevail; colours show only on the theme they were checked against; forced colours drop them;
 * prefers-contrast: more gets its own set; fonts follow the page language.
 */
import { BUILT_IN_PACKAGES, deriveChannelAccent, deriveChannelDesign } from '@al-ummah/theme-packages';
import { DEFAULT_CHANNEL_DESIGN, type PublishedChannelDesign } from '@al-ummah/shared-types';
import { backdropCss, channelDesignRender, forcedModeScript, isContentVar } from '../render';
import { channelRouteOf } from '@/lib/channel-url';
import { channelCardColour } from '../card-colour';

// jsdom has no structuredClone (the theme packages copy with it)
globalThis.structuredClone ??= (<T,>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))) as typeof structuredClone;

function published(over: Partial<PublishedChannelDesign> = {}): PublishedChannelDesign {
  const base = { ...DEFAULT_CHANNEL_DESIGN, themeRef: 'nahas@1.0.0', accent: '#1f8a70', modes: 'both' as const, ...over };
  const pkg = BUILT_IN_PACKAGES[(base.themeRef ?? over.derivedFor ?? 'fawanees@1.3.0').split('@')[0]] ?? BUILT_IN_PACKAGES.fawanees;
  const normal = deriveChannelAccent(pkg, base.accent ?? '#1f8a70', base.modes);
  const more = deriveChannelAccent(pkg, base.accent ?? '#1f8a70', base.modes, { highContrast: true });
  // No theme colour: the publish job derives no colours (only a palette or a look would add vars)
  const colours = base.accent !== null;
  return {
    ...base, version: 1, publishedAt: '2026-12-01T00:00:00.000Z', publishedBy: 'u', derivedFor: base.themeRef ?? 'fawanees@1.3.0',
    vars: colours ? normal.vars : {}, varsMore: colours ? more.vars : {}, tokens: normal.tokens, checks: normal.checks, clamped: normal.clamped, ...over,
  } as PublishedChannelDesign;
}

/** A v2 design as the publish job makes it (deriveChannelDesign, normal and high contrast) */
function publishedV2(over: Partial<PublishedChannelDesign> = {}): PublishedChannelDesign {
  const base = { ...DEFAULT_CHANNEL_DESIGN, themeRef: 'lantern@1.0.0', accent: null, modes: 'both' as const, ...over };
  const ref = base.themeRef ?? 'lantern@1.0.0';
  const pkg = BUILT_IN_PACKAGES[ref.split('@')[0]];
  const input = { modes: base.modes, accent: base.accent, palette: base.palette ?? null, style: base.style ?? null, backdrop: { light: base.backdrop?.light ?? null, dark: base.backdrop?.dark ?? null } };
  const normal = deriveChannelDesign(pkg, input);
  const more = deriveChannelDesign(pkg, input, { highContrast: true });
  return {
    ...base, version: 2, publishedAt: '2026-12-09T00:00:00.000Z', publishedBy: 'u', derivedFor: ref,
    vars: normal.vars, varsMore: more.vars, tokens: normal.tokens, checks: normal.checks, clamped: normal.clamped,
  } as PublishedChannelDesign;
}

const IMAGE = 'img_0123456789abcdef';
const MEDIA = { [IMAGE]: { url: 'https://images.alummahnow.net/channel-design/c1/img_0123456789abcdef.webp', alt: 'The courtyard', width: 1600, height: 900 } };

describe('channelDesignRender', () => {
  it('nothing published: the platform default', () => {
    expect(channelDesignRender(null, { id: 'fawanees' })).toBeNull();
  });

  it('the channel theme prevails; with both modes the viewer picks one', () => {
    const out = channelDesignRender(published(), { id: 'fawanees' })!;
    expect(out.themeId).toBe('nahas');
    expect(out.forcedMode).toBeNull();
    expect(out.accent).toBe(true);
    expect(out.css).toContain('html[data-channel-accent][data-channel-accent].dark{--fanous-color-link:');
    expect(out.css).toContain('html[data-channel-accent][data-channel-accent]:not(.dark){');
    expect(out.css).toMatch(/^@media not \(forced-colors: active\)\{@media not \(prefers-contrast: more\)/);
    expect(out.css).toContain('@media (prefers-contrast: more){');
  });

  it('one mode forces it, and only its colours are written', () => {
    const out = channelDesignRender(published({ modes: 'dark' }), { id: 'lantern' })!;
    expect(out.forcedMode).toBe('dark');
    expect(out.css).not.toContain(':not(.dark)');
    expect(out.css).toContain('html[data-channel-accent][data-channel-accent]{');
  });

  it('on the site theme, colours show only while the site still shows the theme they were checked against', () => {
    const design = published({ themeRef: null, derivedFor: 'fawanees@1.3.0' });
    expect(channelDesignRender(design, { id: 'fawanees' })!.accent).toBe(true);
    expect(channelDesignRender(design, { id: 'fawanees', version: '1.3.0' })!.accent).toBe(true);
    const moved = channelDesignRender(design, { id: 'zujaj' })!;
    expect(moved.themeId).toBe('zujaj');
    expect(moved.accent).toBe(false);
    expect(moved.css).not.toContain('forced-colors');
    // An installed site theme republished at a new version: checked again before colours show
    const installed = published({ themeRef: null, derivedFor: 'eid@1.0.0' });
    expect(channelDesignRender(installed, { id: 'eid', version: '1.1.0' })!.accent).toBe(false);
  });

  it('values that could leave their declaration are dropped', () => {
    const design = published({ modes: 'light' });
    design.vars = { light: { '--fanous-color-primary': 'red;}body{display:none', '--fanous-color-link': '#123456', 'color': 'red' } } as PublishedChannelDesign['vars'];
    design.varsMore = {} as PublishedChannelDesign['varsMore'];
    const out = channelDesignRender(design, { id: 'fawanees' })!;
    expect(out.css).toContain('--fanous-color-link:#123456');
    expect(out.css).not.toContain('display:none');
    expect(out.css).not.toMatch(/[{;]color:/);
  });

  it('fonts: the Latin face first, the Arabic face first under :lang(ar), and they outrank the theme fonts', () => {
    const out = channelDesignRender(published({ font: 'naskh', accent: null }), { id: 'fawanees' })!;
    expect(out.accent).toBe(false);
    const scope = '[data-channel-design][data-channel-design][data-channel-design]';
    expect(out.css).toContain(`${scope},${scope} :is(button,input,textarea,select,.font-inter){font-family:"Source Serif 4",Amiri`);
    expect(out.css).toContain(`${scope}:lang(ar),${scope} :lang(ar){font-family:Amiri,"Source Serif 4"`);
  });

  it('the theme fonts leave the fonts to the theme', () => {
    expect(channelDesignRender(published({ font: 'theme', accent: null }), { id: 'fawanees' })!.css).toBe('');
  });
});

describe('channelDesignRender: design v2 (palette, page look, background image)', () => {
  const site = { id: 'fawanees' };
  const blocks = (css: string) => css.match(/[^{}]+\{[^{}]*\}/g) ?? [];
  /** Every declaration of a var, with the selector it sits under */
  const where = (css: string, name: string) => blocks(css).filter((b) => b.includes(`${name}:`)).map((b) => b.slice(0, b.indexOf('{')));

  it('a palette without a theme colour still applies its colours (N8: whenever the design has any)', () => {
    const out = channelDesignRender(publishedV2({ palette: { dark: { background: '#101a24', surface: '#1b2a3a', text: '#e9eef3' } } }), site)!;
    expect(out.accent).toBe(true);
    expect(where(out.css, '--fanous-color-background')[0]).toBe('html[data-channel-accent][data-channel-accent].dark');
  });

  it('the page look and the cards are scoped to the channel content, never html (CD-D7)', () => {
    const out = channelDesignRender(publishedV2({ style: { corners: 'pill', surfaces: 'glass' }, palette: { light: { surface: '#ffffff' } } }), site)!;
    for (const name of ['--r-lg', '--aun-radius-card', '--fanous-radius-md', '--aun-glass-surface', '--aun-glass-blur']) {
      const sels = where(out.css, name);
      expect(sels.length).toBeGreaterThan(0);
      for (const sel of sels) expect(sel).toMatch(/^html(\.dark|:not\(\.dark\))? \[data-channel-design\]\[data-channel-design\]$/);
    }
    // Colours stay on html (the app's tokens are mapped there)
    for (const sel of where(out.css, '--fanous-color-surface')) expect(sel.startsWith('html[data-channel-accent]')).toBe(true);
  });

  it('a look alone: no colours on html, its vars in the content', () => {
    const out = channelDesignRender(publishedV2({ style: { corners: 'sharp' } }), site)!;
    expect(out.accent).toBe(false);
    expect(out.css).not.toContain('data-channel-accent');
    expect(out.css).toMatch(/\[data-channel-design\]\[data-channel-design\]\{[^}]*--r-/);
  });

  it('isContentVar names the look and card vars only', () => {
    expect(['--r-sm', '--fanous-radius-xl', '--aun-radius-button', '--aun-glass-surface', '--aun-channel-backdrop-opacity', '--fanous-hero-text-muted'].every(isContentVar)).toBe(true);
    expect(['--fanous-color-primary', '--fanous-c-tabs-indicator', '--aun-btn-filled-bg'].some(isContentVar)).toBe(false);
  });

  it('the background image: drawn per mode at the checked strength, the street hidden under it, never under forced colours', () => {
    const design = publishedV2({ backdrop: { dark: { imageId: IMAGE, fit: 'tile', opacity: 0.3, position: 'top' } }, media: MEDIA });
    const out = channelDesignRender(design, site)!;
    expect(out.backdropImage).toBe(true);
    expect(out.css).toContain(`html.dark .channel-image-backdrop{display:block;background-image:url("${MEDIA[IMAGE].url}");background-size:auto;background-repeat:repeat;background-position:center top}`);
    expect(out.css).toContain('html.dark:has(.channel-image-backdrop) .theme-bg:not(.channel-image-backdrop){display:none}');
    expect(out.css).not.toContain('html:not(.dark) .channel-image-backdrop');
    // (with more contrast, only where a strength still keeps text at 7:1)
    expect(out.css).toMatch(/@media not \(forced-colors: active\)\{(?:@media not \(prefers-contrast: more\)\{)?html\.dark \.channel-image-backdrop/);
    // Its strength is the one the publish job checked, in the content (lowered where text needed it)
    const strength = where(out.css, '--aun-channel-backdrop-opacity');
    expect(strength.every((sel) => sel.endsWith('[data-channel-design][data-channel-design]'))).toBe(true);
    const value = Number(/--aun-channel-backdrop-opacity:([0-9.]+)/.exec(out.css)![1]);
    expect(value).toBeGreaterThan(0);
    expect(value).toBeLessThanOrEqual(0.3);
  });

  it('an image the design no longer has (rejected since), or an unsafe URL, is not drawn', () => {
    const backdrop = { light: { imageId: IMAGE, fit: 'cover' as const, opacity: 0.2 } };
    expect(channelDesignRender(publishedV2({ backdrop, media: {} }), site)!.backdropImage).toBe(false);
    const bad = { [IMAGE]: { ...MEDIA[IMAGE], url: 'https://x.test/a.png");}body{display:none;}a{b:url("' } };
    const out = channelDesignRender(publishedV2({ backdrop, media: bad }), site)!;
    expect(out.backdropImage).toBe(false);
    expect(out.css).not.toContain('display:none;}');
    expect(backdropCss({ modes: 'both', backdrop, media: { [IMAGE]: { ...MEDIA[IMAGE], url: 'http://insecure.test/a.png' } } })).toBe('');
  });

  it('draws images from our own image hosts only: never another site, credentials or a port', () => {
    const backdrop = { light: { imageId: IMAGE, fit: 'cover' as const, opacity: 0.2 } };
    for (const url of ['https://evil.example/a.png', 'https://user:pw@images.alummahnow.net/a.png', 'https://images.alummahnow.net:8443/a.png', 'https://alummahnow.net.evil.example/a.png']) {
      expect(backdropCss({ modes: 'both', backdrop, media: { [IMAGE]: { ...MEDIA[IMAGE], url } } })).toBe('');
    }
    expect(backdropCss({ modes: 'both', backdrop, media: MEDIA })).toContain(MEDIA[IMAGE].url);
  });

  it('hides the theme’s backdrop under the image, Fawanees’ lantern street too', () => {
    const css = backdropCss({ modes: 'both', backdrop: { light: { imageId: IMAGE, fit: 'cover', opacity: 0.2 } }, media: MEDIA });
    expect(css).toContain('html:not(.dark):has(.channel-image-backdrop) .theme-bg:not(.channel-image-backdrop){display:none}');
    expect(css).toContain('html:not(.dark):has(.channel-image-backdrop).fanous-street .demo-layer::before,html:not(.dark):has(.channel-image-backdrop).fanous-street .demo-layer::after{content:none}');
  });

  it('with more contrast and no readable strength, the theme’s backdrop stays (no image, nothing hidden)', () => {
    const backdrop = { light: { imageId: IMAGE, fit: 'cover' as const, opacity: 0.2 } };
    const css = backdropCss({ modes: 'both', backdrop, media: MEDIA, varsMore: { light: { '--aun-channel-backdrop-opacity': '0' } } });
    expect(css.startsWith('@media not (prefers-contrast: more){')).toBe(true);
    // The more variant with no strength for the mode: the layer's CSS falls back to 0, so the same
    const missing = backdropCss({ modes: 'both', backdrop, media: MEDIA, varsMore: { light: { '--fanous-color-primary': '#000000' } } });
    expect(missing.startsWith('@media not (prefers-contrast: more){')).toBe(true);
    // No more variant at all: the normal strength applies with more contrast too
    expect(backdropCss({ modes: 'both', backdrop, media: MEDIA }).startsWith('html')).toBe(true);
  });

  it('a mode whose strength is 0 (or stored as 0) draws nothing and hides nothing', () => {
    const image = { imageId: IMAGE, fit: 'cover' as const, opacity: 0.2 };
    expect(backdropCss({ modes: 'both', backdrop: { light: { ...image, opacity: 0 } }, media: MEDIA })).toBe('');
    expect(backdropCss({ modes: 'both', backdrop: { light: image }, media: MEDIA, vars: { light: { '--aun-channel-backdrop-opacity': '0' } } })).toBe('');
    expect(backdropCss({ modes: 'both', backdrop: { light: image }, media: MEDIA, vars: { light: {} } })).toBe('');
    expect(backdropCss({ modes: 'both', backdrop: { light: image }, media: MEDIA, vars: { light: { '--aun-channel-backdrop-opacity': '0.2' } } })).toContain('display:block');
  });

  it('never writes a value that could load a resource or break out of its rule', () => {
    const design = publishedV2({ style: { surfaces: 'glass' } });
    for (const bad of ['url(https://evil.example/t.png)', 'expression(alert(1))', 'red /* x', '"quoted"', "'q'", '@import x', 'image-set(x 1x)', 'javascript:x']) {
      design.vars = { light: { '--fanous-color-primary': bad, '--aun-glass-surface': bad } };
      design.varsMore = {};
      const css = channelDesignRender(design, { id: 'lantern' })!.css;
      expect(css).not.toContain(bad);
    }
  });

  it('builds the card materials again inside the content where the channel has its own cards', () => {
    const out = channelDesignRender(publishedV2({ style: { surfaces: 'glass' } }), { id: 'lantern' })!;
    const content = out.css.split('}').find((rule) => rule.includes('[data-channel-design][data-channel-design]{') && rule.includes('--aun-glass-surface'))!;
    expect(content).toContain('--m-card:linear-gradient(var(--aun-glass-surface),var(--aun-glass-surface))');
    expect(content).toContain('--m-raised:linear-gradient(var(--aun-glass-panel-surface),var(--aun-glass-panel-surface))');
    expect(content).toContain('--m-blur:var(--aun-glass-blur)');
    // Never on html (the shared header and menus keep the site's)
    expect(out.css).not.toMatch(/html\[data-channel-accent\]\[data-channel-accent\][^{]*\{[^}]*--m-card/);
  });

  it('on another theme than the one it was checked against: no colours, no look, no image', () => {
    const design = publishedV2({ themeRef: null, derivedFor: 'lantern@1.0.0', style: { corners: 'pill' }, backdrop: { light: { imageId: IMAGE, fit: 'cover', opacity: 0.2 } }, media: MEDIA } as Partial<PublishedChannelDesign>);
    design.derivedFor = 'lantern@1.0.0';
    const out = channelDesignRender(design, { id: 'zujaj' })!;
    expect(out).toMatchObject({ accent: false, backdropImage: false, css: '' });
  });
});

describe('forcedModeScript', () => {
  it('remembers the viewer mode, then sets the channel one', () => {
    document.documentElement.className = 'dark';
    new Function(forcedModeScript('light'))();
    expect(document.documentElement.dataset.viewerMode).toBe('dark');
    expect(document.documentElement.classList.contains('light')).toBe(true);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it.each(['light', 'dark'] as const)('the script for %s', (mode) => {
    expect(forcedModeScript(mode)).toBe(
      `(function(){var h=document.documentElement;h.dataset.viewerMode=h.classList.contains('dark')?'dark':'light';h.classList.remove('light','dark');h.classList.add("${mode}");h.style.colorScheme="${mode}";})();`,
    );
  });

  it('holds only a known mode, whatever is stored', () => {
    for (const stored of ['</script><b>', '"+x+"', '\u2028', '', undefined]) {
      expect(forcedModeScript(stored as unknown as 'light')).toBe(forcedModeScript('light'));
    }
  });
});

describe('channelRouteOf', () => {
  it.each([
    ['/en/c/lectures', 'handle:lectures'],
    ['/ar/channels/abc123', 'id:abc123'],
    ['/ar/channels/abc123/', 'id:abc123'],
    ['/en/channels', null],
    ['/en/studio/c1/customisation/design', null],
    ['/en/video/abc', null],
    ['/embed/v/vid_1', 'video:vid_1'],
    ['/embed/p/pl1', null],
  ])('%s → %s', (path, route) => {
    expect(channelRouteOf(path)).toBe(route);
  });
});

describe('channelCardColour', () => {
  it('the theme page colour, dark unless the channel is light only', () => {
    const dark = channelCardColour({ themeId: 'nahas', modes: 'both' });
    const light = channelCardColour({ themeId: 'nahas', modes: 'light' });
    expect(dark).toMatch(/^#[0-9a-f]{6}$/);
    expect(light).toMatch(/^#[0-9a-f]{6}$/);
    expect(dark).not.toBe(light);
  });

  it('no design, the site theme or an installed theme: the site card colour', () => {
    expect(channelCardColour(null)).toBeNull();
    expect(channelCardColour({ themeId: null, modes: 'both' })).toBeNull();
    expect(channelCardColour({ themeId: 'eid-lights', modes: 'dark' })).toBeNull();
  });
});
