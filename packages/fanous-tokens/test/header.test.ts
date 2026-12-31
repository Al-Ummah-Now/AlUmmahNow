import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  HEADER_LABELS,
  HEADER_ORDER,
  brandHtml,
  envBadgeHtml,
  langButtonHtml,
  menuButtonHtml,
  modeButtonHtml,
  moreRowsHtml,
  samePath,
  searchHtml,
  signInHtml,
} from '../nav/header.js';
import * as header from '../nav/header.js';
import { modeIconSvg } from '../nav/mode-toggle.js';

/**
 * The header contract (docs/design/NAV.md "Header"): every app renders these strings, or, in React,
 * markup its own tests compare with them. Pinning the exact output here makes a change to the
 * contract visible in review, and every vendored copy is checked against this file.
 */
const css = readFileSync(new URL('../nav/aun-nav.css', import.meta.url), 'utf8');

test('the slots keep one order', () => {
  assert.deepEqual(HEADER_ORDER, ['menu', 'brand', 'env', 'primary', 'actions', 'lang', 'mode', 'account']);
});

test('brand: the logo, the wordmark and the app name, in both languages', () => {
  assert.equal(
    brandHtml({ lang: 'en', href: '/en/', app: 'Status' }),
    '<a class="aun-brand" href="/en/"><img class="aun-brand-mark" src="/brand/logo-64.webp" alt="" width="36" height="36">' +
      '<span class="aun-brand-text"><span class="aun-brand-name">Al Ummah Now</span><span class="aun-brand-app">Status</span></span></a>'
  );
  assert.match(brandHtml({ lang: 'ar', href: '/ar/' }), /<span class="aun-brand-name">الأمة الآن<\/span><\/span><\/a>$/);
  assert.match(brandHtml({ lang: 'en', href: '/?a=1&b=2', logoSrc: '/x.png' }), /href="\/\?a=1&amp;b=2"><img class="aun-brand-mark" src="\/x.png"/);
  // a white-label site passes its own name (escaped); the app line is unchanged
  assert.match(
    brandHtml({ lang: 'en', href: '/', name: 'Shaykh <A> & Co', app: 'Videos' }),
    /<span class="aun-brand-name">Shaykh &lt;A&gt; &amp; Co<\/span><span class="aun-brand-app">Videos<\/span>/
  );
  assert.equal(brandHtml({ lang: 'ar', href: '/', name: '' }), brandHtml({ lang: 'ar', href: '/' }));
});

test('samePath: a self-link from the request path is never protocol-relative', () => {
  assert.equal(samePath('/ar/search?q=a'), '/ar/search?q=a');
  assert.equal(samePath('//evil.example/x?y=1'), '/evil.example/x?y=1');
  assert.equal(samePath('/\\evil.example'), '/evil.example');
  assert.equal(samePath('\\\\evil.example'), '/evil.example');
  assert.equal(samePath('///\\/a'), '/a');
  assert.equal(samePath('https://evil.example/'), '/');
  assert.equal(samePath('evil.example'), '/');
  assert.equal(samePath(''), '/');
  assert.equal(samePath(undefined), '/');
});

test('environment badge: QA and STAGE only', () => {
  assert.equal(
    envBadgeHtml('qa', 'en'),
    '<span class="aun-env" role="note" aria-label="QA environment" title="QA environment">QA</span>'
  );
  assert.match(envBadgeHtml('STAGE', 'ar'), />STAGE<\/span>$/);
  for (const env of ['production', 'development', '', undefined, null]) assert.equal(envBadgeHtml(env, 'en'), '');
});

test('no links to other sites in the header (owner, 2026-11-15)', () => {
  assert.equal(typeof (header as Record<string, unknown>).appLinksHtml, 'undefined');
  assert.ok(!(HEADER_ORDER as readonly string[]).includes('apps'));
  assert.doesNotMatch(css, /\.aun-apps?[\s,{:]|\.aun-app-(mark|name)/);
});

test('language button: the other language, marked with its lang; the name holds the visible label', () => {
  assert.equal(
    langButtonHtml({ lang: 'en', href: '/ar/videos?page=2' }),
    '<a class="aun-lang" href="/ar/videos?page=2" hreflang="ar"><span class="aun-visually-hidden">Switch to Arabic: </span>' +
      '<span lang="ar">العربية</span></a>'
  );
  assert.equal(
    langButtonHtml({ lang: 'ar', href: '/en/' }),
    '<a class="aun-lang" href="/en/" hreflang="en"><span class="aun-visually-hidden">التبديل إلى الإنجليزية: </span>' +
      '<span lang="en">English</span></a>'
  );
  // WCAG 2.5.3 (axe label-content-name-mismatch): no aria-label, so the name is the text content
  // (hidden action + visible label) and the visible label is inside it
  for (const lang of ['en', 'ar'] as const) {
    const html = langButtonHtml({ lang, href: '/x' });
    assert.doesNotMatch(html, /aria-label/i, lang);
    const visible = /<span lang="[a-z]+">([^<]+)<\/span>/.exec(html)![1];
    // the text content: every run of text between tags, joined
    const text = [...html.matchAll(/>([^<]*)</g)].map((m) => m[1]).join('');
    assert.equal(visible, HEADER_LABELS[lang].otherLang, lang);
    assert.ok(text.includes(visible), `${lang}: "${text}" contains "${visible}"`);
    assert.ok(text.startsWith(HEADER_LABELS[lang].switchLang), lang);
  }
});

test('light/dark button: the shared icons and action names', () => {
  const dark = modeButtonHtml({ lang: 'en', dark: true });
  assert.ok(dark.includes(modeIconSvg('sun')));
  assert.match(dark, /aria-label="Switch to light mode" title="Switch to light mode"/);
  assert.match(dark, /^<button type="button" class="aun-icon-btn aun-mode" id="mode-toggle" data-testid="theme-toggle"/);
  assert.ok(modeButtonHtml({ lang: 'ar', dark: false }).includes('التبديل إلى الوضع الداكن'));
});

test('menu button: the videos drawer icon, named, opening the panel popover', () => {
  assert.equal(
    menuButtonHtml({ lang: 'en', panel: 'site-menu' }),
    '<button type="button" class="aun-icon-btn aun-menu-btn aun-menu-collapse" popovertarget="site-menu" aria-label="Menu" title="Menu">' +
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-menu" aria-hidden="true" focusable="false">' +
      '<line x1="4" x2="20" y1="12" y2="12"></line><line x1="4" x2="20" y1="6" y2="6"></line><line x1="4" x2="20" y1="18" y2="18"></line></svg></button>'
  );
  assert.match(menuButtonHtml({ lang: 'ar', panel: 'a"b' }), /popovertarget="a&quot;b" aria-label="القائمة"/);
  // .aun-menu is the account menu's surface (absolute, 21rem wide): the button never wears it
  assert.ok(!/class="([^"]*)"/.exec(menuButtonHtml({ lang: 'en', panel: 'p' }))![1].split(' ').includes('aun-menu'));
});

test('a press on an icon button is the button\'s, also when its icon is drawn anew meanwhile', () => {
  assert.match(css, /\.aun-icon-btn > \* \{\n  pointer-events: none;\n\}/);
});

test('sign in: a solid pill', () => {
  assert.equal(signInHtml({ lang: 'en', href: '/login' }), '<a class="aun-signin" href="/login">Sign in</a>');
  assert.equal(signInHtml({ lang: 'ar', href: '/login' }), '<a class="aun-signin" href="/login">تسجيل الدخول</a>');
});

test('labels exist in both languages', () => {
  assert.deepEqual(Object.keys(HEADER_LABELS.en).sort(), Object.keys(HEADER_LABELS.ar).sort());
});

test('the stylesheet defines every class the builders use, one control height and the breakpoints', () => {
  for (const cls of ['aun-header', 'aun-header-row', 'aun-header-primary', 'aun-header-tools', 'aun-brand', 'aun-brand-mark', 'aun-brand-text',
    'aun-brand-name', 'aun-brand-app', 'aun-env', 'aun-lang', 'aun-icon-btn',
    'aun-signin', 'aun-acct-btn', 'aun-visually-hidden', 'aun-menu-collapse', 'aun-header-panel', 'aun-collapse']) {
    assert.match(css, new RegExp(`\\.${cls}[\\s,{:]`), `.${cls} is styled`);
  }
  // every control is 2.5rem (40px) tall; the bar 4rem, 3.5rem on phones
  for (const sel of ['.aun-lang {\n  display', '.aun-brand {', '.aun-signin {']) {
    const block = css.slice(css.indexOf(sel), css.indexOf('}', css.indexOf(sel)));
    assert.match(block, /min-height: 2\.5rem;/, `${sel} is 2.5rem tall`);
  }
  assert.match(css, /--aun-header-height: 4rem;/);
  assert.match(css, /--aun-header-height: 3\.5rem;/);
  // the bar is exactly 64px / 56px including its 1px bottom border, alone or with a centred row inside
  const bar = css.slice(css.indexOf('.aun-header {'), css.indexOf('}', css.indexOf('.aun-header {')));
  assert.match(bar, /box-sizing: border-box;/);
  assert.match(bar, /min-height: var\(--aun-header-height\);/);
  assert.match(bar, /border-block-end: 1px solid/);
  const row = css.slice(css.indexOf('.aun-header-row {'), css.indexOf('}', css.indexOf('.aun-header-row {')));
  assert.match(row, /min-height: calc\(var\(--aun-header-height\) - 1px\);/);
  // one typeface, and the bar is full width in every app (never centred in a max width)
  assert.match(bar, /font-family: var\(--aun-header-font, system-ui/);
  assert.match(css, /\.aun-header:lang\(ar\) \{\n(  \/\*[^]*?\*\/\n)?  font-family: var\(--aun-header-font-ar, 'Noto Naskh Arabic', 'Geeza Pro', system-ui,/);
  assert.doesNotMatch(row, /max-width/);
  // one line at every width: nothing wraps, the brand is the group that shrinks, its name truncates
  assert.match(bar, /flex-wrap: nowrap;/);
  assert.match(row, /flex-wrap: nowrap;/);
  const brand = css.slice(css.indexOf('.aun-brand {'), css.indexOf('}', css.indexOf('.aun-brand {')));
  assert.match(brand, /flex: 0 1 auto;/);
  const name = css.slice(css.indexOf('.aun-brand-name {'), css.indexOf('}', css.indexOf('.aun-brand-name {')));
  assert.match(name, /text-overflow: ellipsis;/);
  assert.doesNotMatch(css, /--aun-header-max/);
  // below 1024px a site's own links leave the bar for the panel; the menu button shows only there
  assert.match(css, /@media \(max-width: 63\.99rem\) \{[^@]*\.aun-header-primary\.aun-collapse \{\n    display: none;/);
  assert.match(css, /@media \(min-width: 64rem\) \{\n  \.aun-menu-collapse \{\n    display: none;/);
  for (const bp of ['63.99rem', '47.99rem', '39.99rem', '24.99rem']) assert.ok(css.includes(`(max-width: ${bp})`), bp);
  // below 400px language and Sign in narrow after their own rules, so the Arabic Sign in fits a 320px bar
  // signed out only (the language button keeps its 8px next to the account pill)
  const tight = css.indexOf('@media (max-width: 24.99rem) {\n  .aun-lang:has(~ .aun-signin, ~ * .aun-signin) {');
  assert.ok(tight > css.indexOf('.aun-signin {') && tight > css.indexOf('.aun-lang {\n  display'), 'the 400px Sign in / language rule comes after theirs');
  assert.match(css.slice(tight, css.indexOf('\n}\n', tight)), /\.aun-signin \{\n    padding-inline: var\(--fanous-spacing-md, 12px\);/);
  // below 360px, signed out, they narrow again, after the 400px rules (apps/web/e2e/themes/header-phone.spec.ts measures it)
  const tightest = css.indexOf('@media (max-width: 22.49rem) {');
  assert.ok(tightest > tight, 'the 360px rule comes after the 400px one');
  assert.match(css.slice(tightest, css.indexOf('\n}\n', tightest)), /\.aun-signin \{\n    font-size: 0\.8125rem;/);
});

test('the account name has one width, so switching who you act as never moves the header (AUDIT-2 2026-11-21)', () => {
  const css = readFileSync(new URL('../nav/aun-nav.css', import.meta.url), 'utf8');
  const name = css.slice(css.indexOf('.aun-acct-name {'), css.indexOf('}', css.indexOf('.aun-acct-name {')));
  // a fixed slot, not a cap: "Community Corner" and "Amina Yusuf" take the same room
  assert.match(name, /inline-size: \d+(\.\d+)?rem;/);
  assert.doesNotMatch(name, /max-width/);
  // a longer name ends in an ellipsis on one line
  assert.match(name, /text-overflow: ellipsis;/);
  assert.match(name, /white-space: nowrap;/);
});

test('search: one control in every app, an icon below 1024px that opens it as a sheet (AUDIT-2 2026-11-22)', () => {
  const html = searchHtml({ lang: 'en', action: '/en/search', placeholder: 'Search videos & more' });
  const svg = (name: string, body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-${name}" aria-hidden="true" focusable="false">${body}</svg>`;
  const glass = svg('search', '<circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>');
  assert.equal(
    html,
    `<button type="button" class="aun-icon-btn aun-search-open" popovertarget="aun-search" data-testid="header-search-open" aria-label="Search" title="Search">${glass}</button>` +
      '<div class="aun-search-slot" id="aun-search" popover="auto" data-testid="header-search-sheet">' +
      '<button type="button" class="aun-search-back" popovertarget="aun-search" popovertargetaction="hide" data-testid="header-search-back" aria-label="Back" title="Back">' +
      svg('arrow-left', '<path d="m12 19-7-7 7-7"></path><path d="M19 12H5"></path>') + '</button>' +
      '<form class="aun-search" role="search" aria-label="Search" action="/en/search" method="get">' +
      '<input class="aun-search-input" type="search" name="q" value="" placeholder="Search videos &amp; more" aria-label="Search" autocomplete="off" enterkeyhint="search" maxlength="200" data-testid="header-search-input">' +
      `<button type="submit" class="aun-search-submit" aria-label="Search" data-testid="header-search-submit">${glass}</button>` +
      '</form></div>'
  );
  const ar = searchHtml({ lang: 'ar', action: '/ar/pages', name: 's', value: '"x"', id: 'cms-search' });
  assert.match(ar, /popovertarget="cms-search" data-testid="header-search-open" aria-label="بحث"/);
  assert.match(ar, /aria-label="رجوع"/);
  assert.match(ar, /name="s" value="&quot;x&quot;"/);
});

test('search: the videos header\'s pill, sizes and tokens, in the bar from 1024px and a sheet below', () => {
  const rule = (sel: string) => {
    const i = css.indexOf(`\n${sel} {`);
    assert.ok(i >= 0, sel);
    return css.slice(i, css.indexOf('}', i));
  };
  for (const cls of ['aun-search-slot', 'aun-search', 'aun-search-field', 'aun-search-input', 'aun-search-clear', 'aun-search-submit',
    'aun-search-launch', 'aun-search-kbd', 'aun-search-back', 'aun-search-open']) {
    assert.match(css, new RegExp(`\\.${cls}[\\s,{:]`), `.${cls} is styled`);
  }
  // centred in the room the other groups leave, at most 640px
  const slot = rule('.aun-search-slot');
  assert.match(slot, /max-width: 40rem;/);
  assert.match(slot, /margin-inline: auto;/);
  // a 40px pill: one 1px border, the search tokens; the focus ring is 2px of the focus colour
  const pill = rule('.aun-search');
  for (const re of [/height: 2\.5rem;/, /border: 1px solid var\(--fanous-c-nav-search-border\);/, /border-radius: var\(--fanous-radius-full, 999px\);/,
    /background: var\(--fanous-c-nav-search-bg\);/]) assert.match(pill, re);
  assert.match(css, /\.aun-search:focus-within,\n\.aun-search-launch:focus-visible \{\n  border-color: var\(--fanous-c-upload-focus\);\n  box-shadow: inset 0 0 0 1px var\(--fanous-c-upload-focus\);/);
  const input = rule('.aun-search-input');
  assert.match(input, /padding-inline: var\(--fanous-spacing-lg, 16px\) var\(--fanous-spacing-sm, 8px\);/);
  assert.match(input, /font-size: 0\.9375rem;/);
  assert.match(input, /color: var\(--fanous-c-nav-search-text\);/);
  assert.match(css, /\.aun-search-input::placeholder,\n\.aun-search-launch \.aun-search-input \{\n  color: var\(--fanous-c-nav-search-placeholder\);/);
  // typed text stops before the clear button (AUDIT frames 2026-11-22 and 2026-12-15: a long query
  // under the ✕): the ✕ is a flex item after the input, never laid over it, in either direction
  const clear = rule('.aun-search-clear');
  assert.match(clear, /position: static;/);
  assert.match(clear, /flex: none;/);
  assert.match(clear, /margin-inline-end: 6px;/);
  assert.doesNotMatch(clear, /position: absolute;/);
  assert.doesNotMatch(css, /\.aun-search-field:has\(\.aun-search-clear\) \.aun-search-input/);
  // the launcher's ⌘K hint keeps its gap in Arabic too: on the segment, never on the dir=ltr hint
  assert.match(css, /\.aun-search-kbd \+ \.aun-search-submit \{\n  margin-inline-start: var\(--fanous-spacing-sm, 8px\);/);
  assert.doesNotMatch(rule('.aun-search-kbd'), /margin-inline/);
  // the end segment: 52px behind a divider, a 20px icon
  const submit = rule('.aun-search-submit');
  assert.match(submit, /width: 3\.25rem;/);
  assert.match(submit, /border-inline-start: 1px solid var\(--fanous-c-nav-search-border\);/);
  assert.match(submit, /color: var\(--fanous-c-nav-icon\);/);
  assert.match(rule('.aun-search-submit svg'), /width: 1\.25rem;/);
  // below 1024px: the icon shows, the slot hides until it opens as the bar-high sheet in the bar's material
  const narrow = css.slice(css.indexOf('@media (max-width: 63.99rem) {\n  .aun-search-open {'));
  const sheet = narrow.slice(narrow.indexOf('.aun-search-slot:popover-open {'), narrow.indexOf('}', narrow.indexOf('.aun-search-slot:popover-open {')));
  for (const re of [/position: fixed;/, /height: var\(--aun-header-height, 4rem\);/, /background: var\(--aun-header-bg, var\(--aun-header-band, var\(--fanous-c-nav-bg\)\)\);/])
    assert.match(sheet, re);
  assert.match(narrow, /^@media \(max-width: 63\.99rem\) \{\n  \.aun-search-open \{\n    display: inline-flex;/);
  assert.match(narrow, /\n  \.aun-search-slot \{\n    display: none;/);
});

test('larger text: a menu row for each control that leaves the bar, with its icon and its words', () => {
  const rows = moreRowsHtml({ lang: 'en', dark: true, href: '/ar/x?a=1&b=2', searchId: 'aun-search' });
  const names = [...rows.matchAll(/<(button|a) type="button" class="aun-more (aun-more-[a-z]+)"|<(a) class="aun-more (aun-more-[a-z]+)"/g)].map((m) => [m[1] ?? m[3], m[2] ?? m[4]]);
  assert.deepEqual(names, [['button', 'aun-more-search'], ['button', 'aun-more-mode'], ['a', 'aun-more-lang']]);
  for (const words of ['<span>Search</span></button>', '<span>Switch to light mode</span></button>', '<span>Switch to Arabic: <span lang="ar">العربية</span></span></a>']) assert.ok(rows.includes(words), words);
  assert.match(rows, /popovertarget="aun-search"/);
  assert.match(rows, /href="\/ar\/x\?a=1&amp;b=2" hreflang="ar"/);
  assert.ok(rows.includes(modeIconSvg('sun')));
  const ar = moreRowsHtml({ lang: 'ar', dark: false, href: '/en/' });
  assert.doesNotMatch(ar, /aun-more-search/); // no search in the bar, no row
  assert.match(ar, /<span>التبديل إلى الوضع الداكن<\/span>/);
  assert.match(ar, /<span>التبديل إلى الإنجليزية: <span lang="en">English<\/span><\/span>/);
});

test('larger text: a control is in the bar or in the menu, never both or neither, and nothing changes at 20rem and up', () => {
  // each row is hidden from the width its control is shown from
  const at = (query: string, sel: string) =>
    [...css.matchAll(/@media ([^{]+) \{\n([^]*?)\n\}/g)].filter((m) => m[1].startsWith(query) && m[2].includes(sel + ' {') || (m[1].startsWith(query) && m[2].includes(sel + ',')))
      .map((m) => Number(/min-width: ([\d.]+)rem/.exec(m[1])?.[1])).filter((n) => n <= 20);
  const pairs: [string, string, number][] = [
    ['.aun-more-search', '.aun-header-more .aun-search-open', 20],
    ['.aun-more-mode:lang(ar)', '.aun-header-more .aun-mode:lang(ar)', 20],
    ['.aun-more-mode:not(:lang(ar))', '.aun-header-more .aun-mode', 19],
    ['.aun-more-lang:lang(ar)', '.aun-header-more .aun-lang:lang(ar)', 20],
    ['.aun-more-lang:not(:lang(ar))', '.aun-header-more .aun-lang', 16.5],
    ['.aun-more-bell', '.aun-header-more .aun-bell', 12.5],
  ];
  for (const [row, control, width] of pairs) {
    assert.deepEqual(at('(min-width', row), [width], row);
    assert.deepEqual(at('not all and (min-width', control), [width], control);
  }
  // every rule for the bar itself is below 20rem
  const outside = css.replace(/@media not all and \(min-width: [\d.]+(?:rem|px)\) \{\n[^]*?\n\}/g, '').replace(/\/\*[^]*?\*\//g, '');
  assert.doesNotMatch(outside, /\.aun-header-more/);
});

test('a menu taller than the phone scrolls: its rows never shrink below their words', () => {
  const at = css.indexOf('.aun-header-panel a,\n.aun-header-panel button.aun-more {');
  assert.ok(at > 0);
  assert.match(css.slice(at, css.indexOf('}', at)), /flex: none;/);
});
