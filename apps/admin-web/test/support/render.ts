/**
 * Static render inside <I18nProvider>, as every admin page is (app/layout.tsx). Server sections take
 * their translator as a prop, but the help they carry (the card "!" and the tooltips, client
 * components) reads the language from the provider, so a section rendered bare would throw.
 *
 * The locale is the one given, else the element's own `locale` prop, else its translator's
 * (`t('common.sep')` is «، » in Arabic), else English.
 */
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../../src/i18n/I18nProvider';

type Locale = 'en' | 'ar';

function localeOf(el: React.ReactElement): Locale {
  const props = (el.props ?? {}) as { locale?: unknown; t?: unknown };
  if (props.locale === 'ar' || props.locale === 'en') return props.locale;
  if (typeof props.t === 'function') return String((props.t as (k: string) => string)('common.sep')).includes('،') ? 'ar' : 'en';
  return 'en';
}

/** The element inside the provider, for a test that calls renderToStaticMarkup itself. */
export function withI18n(el: React.ReactElement, locale?: Locale): Parameters<typeof renderToStaticMarkup>[0] {
  const Provider = I18nProvider as unknown as React.FC<{ locale: Locale; theme: null; children?: React.ReactNode }>;
  return React.createElement(Provider, { locale: locale ?? localeOf(el), theme: null }, el) as never;
}

export function renderStatic(el: React.ReactElement, locale?: Locale): string {
  return renderToStaticMarkup(withI18n(el, locale));
}

/** The tooltip bubbles (popover="manual") are the help, not the element's own text: the markup without them. */
export function dropBubbles(html: string): string {
  let out = html;
  for (let i = out.indexOf(' popover="manual"'); i >= 0; i = out.indexOf(' popover="manual"')) {
    const start = out.lastIndexOf('<span', i);
    let depth = 0;
    let j = start;
    for (const m of out.slice(start).matchAll(/<(\/?)span\b[^>]*>/g)) {
      depth += m[1] ? -1 : 1;
      if (depth === 0) {
        j = start + m.index! + m[0].length;
        break;
      }
    }
    out = out.slice(0, start) + out.slice(j);
  }
  return out;
}
