/**
 * Regression guards for the theme & accessibility audit fixes:
 * - #1672: Button variants, shared surfaces, form fields, switches, tabs, and upload actions use AA
 *   disabled tokens, never opacity fading
 * - #1548: system.css has no blanket `main [class*="justify-between"]{flex-wrap:wrap}` rule
 * - #1566: Arabic clamped titles keep roomier line-height + dir="auto" so Zujaj bold final «ي» dots
 *   are not clipped
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buttonVariants } from '../button';

describe('Button & control disabled accessibility (#1672)', () => {
  const surfaces = readFileSync(join(process.cwd(), '../../packages/fanous-tokens/surfaces/aun-surfaces.css'), 'utf8');
  const systemCss = readFileSync(join(process.cwd(), 'src/theme/system.css'), 'utf8');

  it.each([
    ['default', 'primary'],
    ['destructive', 'destructive'],
    ['outline', 'secondary'],
    ['secondary', 'secondary'],
    ['ghost', 'ghost'],
  ] as const)('Button variant %s uses Fanous %s disabled tokens and never opacity', (variant, token) => {
    const classes = buttonVariants({ variant });
    expect(classes).not.toMatch(/opacity/);
    expect(classes).toContain('disabled:cursor-not-allowed');
    expect(classes).toContain(`disabled:bg-[var(--fanous-c-button-${token}-disabled-bg)]`);
    expect(classes).toContain(`disabled:text-[var(--fanous-c-button-${token}-disabled-text)]`);
  });

  it.each([
    ['aun-disabled-primary', 'button-primary'],
    ['aun-disabled-secondary', 'button-secondary'],
    ['aun-disabled-ghost', 'button-ghost'],
    ['aun-disabled-destructive', 'button-destructive'],
    ['aun-disabled-icon', 'button-icon'],
    ['aun-disabled-field', 'button-secondary'],
  ] as const)('shared helper .%s maps to Fanous --fanous-c-%s-disabled-* tokens', (cls, token) => {
    expect(surfaces).not.toMatch(/\.aun-btn:disabled[^}]*opacity:/);
    const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rule = surfaces.match(new RegExp(`\\.${escaped}:disabled[^{]*\\{([^}]*)\\}`))?.[1] ?? '';
    expect(rule).toContain(`--fanous-c-${token}-disabled-bg`);
    expect(rule).toContain(`--fanous-c-${token}-disabled-text`);
    expect(rule).toContain('cursor: not-allowed');
  });

  it('system.css resets disabled form fields with !important so disabled inputs look disabled (B1)', () => {
    expect(systemCss).toMatch(/\.f-input:is\(:disabled,\[aria-disabled="true"\]\),input:not\(\[type=checkbox\]\)[^\n{]*\{[^}]*--fanous-c-button-secondary-disabled-bg\)!important[^}]*--fanous-c-button-secondary-disabled-text\)!important/);
  });

  it('system.css resets disabled bg-purple/indigo/slate/gray-7/gray-9 buttons and guards hover/active (B2)', () => {
    const disabledLine = systemCss.split('\n').find((l) => l.includes('bg-purple-') && l.includes(':is(:disabled,[aria-disabled="true"])')) ?? '';
    for (const family of ['bg-gray-7', 'bg-gray-8', 'bg-gray-9', 'bg-slate-', 'bg-black', 'bg-purple-', 'bg-indigo-', 'bg-blue-']) {
      expect(disabledLine).toContain(family);
    }
    expect(disabledLine).toContain('--fanous-c-button-primary-disabled-bg');
    expect(systemCss).toContain(':not(:disabled):not([aria-disabled="true"]):hover');
  });

  it('system.css orders .sw:disabled .sw-track after .sw[aria-checked=true] .sw-track (N8)', () => {
    const checkedPos = systemCss.indexOf('.sw[aria-checked=true] .sw-track');
    const disabledPos = systemCss.indexOf('.sw:disabled .sw-track');
    expect(checkedPos).toBeGreaterThan(-1);
    expect(disabledPos).toBeGreaterThan(checkedPos);
  });

  it('tabs, upload-action, select, dropdown-menu, and youtube-import use disabled tokens with no opacity fade (S5, N9)', () => {
    const tabs = readFileSync(join(process.cwd(), 'src/components/ui/tabs.tsx'), 'utf8');
    expect(tabs).not.toContain('disabled:pointer-events-none');
    expect(tabs).toContain('aun-disabled-ghost');

    const globals = readFileSync(join(process.cwd(), 'src/app/globals.css'), 'utf8');
    const uploadRule = globals.match(/\.upload-action\[aria-disabled='true'\]\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(uploadRule).toContain('--fanous-c-upload-disabled-bg');
    expect(uploadRule).toContain('--fanous-c-upload-disabled-text');
    expect(uploadRule).not.toMatch(/opacity/);

    const ytCss = readFileSync(join(process.cwd(), 'src/theme/youtube-import.css'), 'utf8');
    const ytRule = ytCss.match(/\.yt-row\[data-disabled\]\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(ytRule).toContain('--fanous-c-button-secondary-disabled-bg');
    expect(ytRule).not.toMatch(/opacity/);
  });
});

describe('Theme stylesheet regressions (#1548, #1566)', () => {
  const systemCss = readFileSync(join(process.cwd(), 'src/theme/system.css'), 'utf8');

  it('does not globally force flex-wrap on every justify-between row inside main (#1548)', () => {
    expect(systemCss).not.toMatch(/main\s+\[class\*=["']justify-between["']\]\s*\{[^}]*flex-wrap\s*:\s*wrap/);
  });

  it('gives Arabic clamped titles >= 1.65 line-height and dir="auto" so Zujaj bold final «ي» dots stay unclipped (#1566)', () => {
    expect(systemCss).toMatch(/html\[lang=ar\] \.video-card h3[^{]*\{line-height:1\.65\}/);
    expect(systemCss).toMatch(/html\[lang=ar\] \.related-videos \.rv-title[^{]*\{line-height:1\.65\}/);

    const homeRails = readFileSync(join(process.cwd(), 'src/theme/home-rails.css'), 'utf8');
    expect(homeRails).toContain('.hlib-next-title:dir(rtl)');

    const libraryList = readFileSync(join(process.cwd(), 'src/theme/library-list.css'), 'utf8');
    expect(libraryList).toMatch(/html\[lang=ar\] \.lbl-row-title,\.lbl-row-title:dir\(rtl\),\.lbl-row-title:lang\(ar\)\{line-height:1\.65\}/);

    const homeHero = readFileSync(join(process.cwd(), 'src/components/ThemeDemo/HomeHero.tsx'), 'utf8');
    expect(homeHero).toMatch(/<h2\s+dir="auto"/);

    const playlistFrame = readFileSync(join(process.cwd(), 'src/components/PlaylistCard/PlaylistCardFrame.tsx'), 'utf8');
    expect(playlistFrame).toMatch(/<h3\s+dir="auto"\s+className="(?:[^"]*\s)?plc-title(?:\s[^"]*)?"/);
    const playlistCard = readFileSync(join(process.cwd(), 'src/theme/playlist-card.css'), 'utf8');
    expect(playlistCard).toMatch(/html\[lang=ar\] \.plc-title,\.plc-title:dir\(rtl\)\{line-height:1\.65\}/);

    // The rule that puts a clamped title at the page's side (.own-dir) leaves its line height alone
    const ownDirRules = systemCss.match(/\.own-dir\[dir=auto\][^{]*\{[^}]*\}/g) ?? [];
    expect(ownDirRules.length).toBeGreaterThan(1);
    expect(ownDirRules.join('')).not.toMatch(/line-height|font:/);
  });
});
