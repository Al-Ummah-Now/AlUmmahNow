/**
 * The header's Light / Dark toggle is the reference for every app (docs/design/NAV.md): the shared
 * markup in packages/fanous-tokens/nav/mode-toggle.js (used by the status page and copied by www,
 * the CMS and Auth) must stay equal to what lucide-react renders here. AppShell takes its names from it.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { Sun } from 'lucide-react';
import { Moon } from '@/components/ui/lucide-legacy-icons';
import { MODE_TOGGLE_LABELS, modeIconSvg, modeToggleLabel } from '../../../../../../packages/fanous-tokens/nav/mode-toggle.js';

/** lucide-react's markup without React's self-closing differences, attribute by attribute. */
const norm = (svg: string) => svg.replace(/\s+focusable="false"/, '').replace(/<(\w+)([^>]*?)\s*\/>/g, '<$1$2></$1>');

describe('shared Light / Dark toggle', () => {
  it('matches the rendered Sun and the original Moon exactly', () => {
    expect(norm(modeIconSvg('sun'))).toBe(renderToStaticMarkup(<Sun aria-hidden="true" />));
    const moon = renderToStaticMarkup(<Moon aria-hidden="true" />);
    expect(moon).toContain('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"></path>');
    expect(norm(modeIconSvg('moon'))).toBe(moon);
  });

  it('names the mode it switches to, en and ar (the copies in www, the CMS and Auth use these words)', () => {
    expect(MODE_TOGGLE_LABELS).toEqual({
      en: { toLight: 'Switch to light mode', toDark: 'Switch to dark mode' },
      ar: { toLight: 'التبديل إلى الوضع الفاتح', toDark: 'التبديل إلى الوضع الداكن' },
    });
    expect(modeToggleLabel('en', true)).toBe('Switch to light mode');
    expect(modeToggleLabel('ar', false)).toBe('التبديل إلى الوضع الداكن');
  });
});
