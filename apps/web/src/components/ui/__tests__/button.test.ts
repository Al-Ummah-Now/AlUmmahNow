/**
 * Regression guards for the theme & accessibility audit fixes:
 * - #1672: Button variants and shared surfaces use AA disabled tokens, never opacity fading
 * - #1548: system.css has no blanket `main [class*="justify-between"]{flex-wrap:wrap}` rule
 * - #1566: Arabic card titles keep roomier line-height so Zujaj bold final «ي» dots are not clipped
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buttonVariants } from '../button';

describe('Button disabled accessibility (#1672)', () => {
  it.each([
    ['default', 'primary'],
    ['destructive', 'destructive'],
    ['outline', 'secondary'],
    ['secondary', 'secondary'],
    ['ghost', 'ghost'],
  ] as const)('variant %s uses Fanous %s disabled tokens and never opacity', (variant, token) => {
    const classes = buttonVariants({ variant });
    expect(classes).not.toMatch(/opacity/);
    expect(classes).toContain('disabled:cursor-not-allowed');
    expect(classes).toContain(`disabled:bg-[var(--fanous-c-button-${token}-disabled-bg)]`);
    expect(classes).toContain(`disabled:text-[var(--fanous-c-button-${token}-disabled-text)]`);
  });

  it('shared surfaces stylesheet replaces opacity fade on disabled buttons with Fanous tokens', () => {
    const surfaces = readFileSync(join(process.cwd(), '../../packages/fanous-tokens/surfaces/aun-surfaces.css'), 'utf8');
    expect(surfaces).not.toMatch(/\.aun-btn:disabled[^}]*opacity:/);
    for (const cls of [
      'aun-disabled-primary',
      'aun-disabled-secondary',
      'aun-disabled-ghost',
      'aun-disabled-destructive',
      'aun-disabled-icon',
      'aun-disabled-field',
    ]) {
      expect(surfaces).toContain(`.${cls}:disabled`);
    }
  });
});

describe('Theme stylesheet regressions (#1548, #1566)', () => {
  const systemCss = readFileSync(join(process.cwd(), 'src/theme/system.css'), 'utf8');

  it('does not globally force flex-wrap on every justify-between row inside main (#1548)', () => {
    expect(systemCss).not.toMatch(/main\s+\[class\*=["']justify-between["']\]\s*\{[^}]*flex-wrap\s*:\s*wrap/);
  });

  it('gives Arabic card and related titles 1.65 line-height so Zujaj bold final «ي» dots stay unclipped (#1566)', () => {
    expect(systemCss).toContain('html[lang=ar] .video-card h3');
    expect(systemCss).toContain('html[lang=ar] .related-videos .rv-title');
    expect(systemCss).toMatch(/html\[lang=ar\] \.video-card h3[^{]*\{line-height:1\.65\}/);
    expect(systemCss).toMatch(/html\[lang=ar\] \.related-videos \.rv-title[^{]*\{line-height:1\.65\}/);
  });
});
