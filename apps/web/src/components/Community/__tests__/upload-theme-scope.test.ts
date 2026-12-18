import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The video upload page's "one frame" theme rules in system.css once matched any
 * `main:has(input[type=file])`. Studio's New Post composer renders an `<input type="file">`
 * alongside a `border-dashed` dropzone inside the `Post content` card, so that broad rule
 * set `padding: 0 !important` and stripped the card's border and background.
 *
 * Scoping those rules to `.upload-mode-panel` keeps `/upload` single-framed while leaving
 * Studio composers and other pages with file inputs untouched.
 */
describe('upload theme rule scoping', () => {
  const systemCss = readFileSync(join(__dirname, '../../../theme/system.css'), 'utf8');
  const fawaneesCss = readFileSync(join(__dirname, '../../../theme/fawanees.css'), 'utf8');

  it('scopes upload-only rules to .upload-mode-panel rather than any main with a file input', () => {
    expect(systemCss).not.toMatch(/main:has\(input\[type=file\]\)/);
    expect(fawaneesCss).not.toMatch(/main:has\(input\[type=file\]\)/);
    expect(systemCss).toMatch(/#upload-mode-panel-single\s+:has\(>\*>\[class\*="border-dashed"\]\)/);
    expect(fawaneesCss).toMatch(/\.upload-mode-panel\s+button\[aria-pressed=false\]/);
  });
});
