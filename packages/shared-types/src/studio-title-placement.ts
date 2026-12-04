/** The desktop editor shapes each line independently and uses the first line for the block's side. */
export function studioTitleDirection(text: string): 'ltr' | 'rtl' {
  for (const char of text) {
    if (/[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/u.test(char)) return 'rtl';
    if (/\p{Letter}/u.test(char)) return 'ltr';
  }
  return 'ltr';
}

export function studioTitleSide(side: 'start' | 'center' | 'end', direction: 'ltr' | 'rtl'): 'left' | 'center' | 'right' {
  if (side === 'center') return 'center';
  return (side === 'start') !== (direction === 'rtl') ? 'left' : 'right';
}

export function studioTitleLines(text: Record<string, string | undefined>): [locale: string, text: string][] {
  const rank = (locale: string) => locale === 'ar' ? 0 : locale === 'en' ? 1 : 2;
  return Object.entries(text)
    .flatMap(([locale, line]): [string, string][] => line?.trim() ? [[locale, line.trim()]] : [])
    .sort(([a], [b]) => rank(a) - rank(b) || (a === b ? 0 : a < b ? -1 : 1));
}
