import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compilePackage, resolvedColors } from '../src/compile.ts';
import { brandUsage, unlinkedBrandColors } from '../src/brand-links.ts';
import { duplicatePackage, nextVersion } from '../src/edit.ts';
import { checkSchema } from '../src/json-schema.ts';
import { parseRefs, toCss } from '../src/refs.ts';
import { SCHEMA } from '../src/schema.generated.ts';
import type { ThemePackage } from '../src/types.ts';
import { svgProblem, validatePackage } from '../src/validate.ts';
import { createZip, crc32, readThemeUpload, MAX_ZIP_BYTES, packageToZip, readZip, zipToPackage } from '../src/zip.ts';
import { BUILT_IN, THEMES_DIR, loadPackageDir } from '../scripts/load.ts';

const fawanees = () => loadPackageDir(`${THEMES_DIR}/fawanees`);
const clone = <T>(v: T): T => structuredClone(v);
const messages = (r: { errors: { path: string; message: string }[] }) => r.errors.map((e) => `${e.path}: ${e.message}`);

test('the generated schema module is the published schema', () => {
  const published = JSON.parse(readFileSync(new URL('../../../docs/themes/theme-package.v1.schema.json', import.meta.url), 'utf8'));
  assert.deepEqual(SCHEMA, published);
});

test('every built-in package is valid, with its assets', () => {
  for (const id of BUILT_IN.ids) {
    const { theme, assets } = loadPackageDir(`${THEMES_DIR}/${id}`);
    const result = validatePackage(theme, { assets, builtIn: true });
    assert.deepEqual(messages(result), [], id);
    assert.equal(theme.id, id);
  }
});

test('schema: names the missing field, the unknown field and the bad value', () => {
  const { theme } = fawanees();
  const t = clone(theme) as any;
  delete t.components.header.style.edge;
  t.components.header.colors.light.bg = 'gold';
  t.tokens.color.dark.oops = '#000000';
  t.surprise = true;
  const errs = messages(validatePackage(t));
  assert.ok(errs.includes('components.header.style.edge: is missing'), errs.join('\n'));
  assert.ok(errs.some((e) => e.startsWith('components.header.colors.light.bg: must be hexColor or colorRef')), errs.join('\n'));
  assert.ok(errs.includes('tokens.color.dark.oops: is not a known field'));
  assert.ok(errs.includes('surprise: is not a known field'));
  t['x-notes'] = 'kept';
  assert.ok(!messages(validatePackage(t)).some((e) => e.startsWith('x-notes')));
});

test('layered backgrounds: a colour layer is refused, a gradient is accepted (#937)', () => {
  const { theme } = fawanees();
  const t = clone(theme) as any;
  t.components.card.style.background = 'linear-gradient(135deg,color-mix(in srgb,white 16%,transparent),transparent 46%),color-mix(in srgb,{color.surface} 84%,transparent)';
  t.components.menu.style.background = '{color.surface}';
  const errs = messages(validatePackage(t));
  assert.ok(errs.some((e) => e.startsWith('components.card.style.background: has a colour layer (color-mix(')), errs.join('\n'));
  assert.ok(errs.some((e) => e.startsWith('components.menu.style.background: has a colour layer')), errs.join('\n'));
  t.components.card.style.background = 'linear-gradient(135deg,white,transparent 46%),linear-gradient(color-mix(in srgb,{color.surface} 84%,transparent),color-mix(in srgb,{color.surface} 84%,transparent))';
  t.components.menu.style.background = 'linear-gradient({color.surface},{color.surface})';
  assert.ok(!messages(validatePackage(t)).some((e) => e.includes('colour layer')));
});

test('schema: CSS values cannot break out of their declaration or load remote content', () => {
  const bad = ['red;}body{display:none', 'url(https://evil.example/x.png)', '</style><script>', 'var(--fanous-color-primary)', '@import x', 'expression(alert(1))', '{nope.thing}', 'a\\62 c'];
  for (const value of bad) assert.ok(checkSchema(value, SCHEMA.$defs.cssValue, SCHEMA).length > 0, value);
  for (const value of ['none', 'linear-gradient(180deg,{color.primary},transparent)', 'path("M0 0L1 1Z")', 'radial-gradient(at var(--from) 50%,{material.glow},transparent)', '{asset:assets/bg.svg} center/cover no-repeat'])
    assert.deepEqual(checkSchema(value, SCHEMA.$defs.cssValue, SCHEMA), [], value);
});

test('schema: asset paths stay inside assets/', () => {
  for (const p of ['assets/../theme.json', '/etc/passwd', 'https://x/y.png', 'assets/x.exe', 'logo.png']) assert.ok(checkSchema(p, SCHEMA.$defs.asset, SCHEMA).length > 0, p);
  assert.deepEqual(checkSchema('assets/ornaments/star-1.svg', SCHEMA.$defs.asset, SCHEMA), []);
});

test('references: unknown names, missing files and loops are errors', () => {
  const { theme, assets } = fawanees();
  const t = clone(theme);
  t.components.card.style!.edge = '0 0 0 1px {color.nope},0 0 4px {material.nope}';
  t.components.page.style!.background = '{asset:assets/missing.svg}';
  t.tokens.color.light.surface = '{color.surfaceRaised}';
  t.tokens.color.light.surfaceRaised = '{color.surface}';
  const errs = messages(validatePackage(t, { assets }));
  assert.ok(errs.some((e) => e.includes('{color.nope} names an unknown colour role')), errs.join('\n'));
  assert.ok(errs.some((e) => e.includes('{material.nope} names an unknown material')));
  assert.ok(errs.some((e) => e.includes('names assets/missing.svg, which is not in the package')));
  assert.ok(errs.some((e) => e.includes('colour references loop')));
});

test('assets: unsafe SVGs, fake extensions and unused files', () => {
  assert.equal(svgProblem('<svg><script>alert(1)</script></svg>'), 'contains a script or entity');
  assert.equal(svgProblem('<svg><image href="https://x/y.png"/></svg>'), 'contains an external reference');
  assert.equal(svgProblem('<svg onload="x()"></svg>'), 'contains a script or entity');
  assert.equal(svgProblem('<svg><use href="#a"/></svg>'), undefined);
  const { theme, assets } = fawanees();
  const extra = { ...assets, 'assets/fake.png': new TextEncoder().encode('<svg></svg>'), 'assets/spare.svg': new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>') };
  const result = validatePackage(theme, { assets: extra });
  assert.ok(messages(result).includes('assets/fake.png: is not a real .png file'));
  assert.ok(result.warnings.some((w) => w.path === 'assets/spare.svg'));
});

test('contrast: a text colour that fails WCAG AA names the pair and the ratio', () => {
  const { theme } = fawanees();
  const t = clone(theme);
  t.tokens.color.light.textPrimary = '#f3eee5';
  const errs = messages(validatePackage(t));
  assert.ok(errs.some((e) => e.startsWith('tokens.color.light.textPrimary: #f3eee5 on background #f3eee5 is 1.00:1, needs 4.5:1')), errs.join('\n'));
  const u = clone(theme);
  u.components.header.colors!.light.text = u.components.header.colors!.light.bg;
  assert.ok(messages(validatePackage(u)).some((e) => e.startsWith('components.header.colors.light.text: nav.text')));
});

test('contrast: accent must reach 4.5:1 on the background and surfaces in both modes', () => {
  const { theme } = fawanees();
  const t = clone(theme);
  t.tokens.color.light.accent = '#8f8279';
  t.tokens.color.dark.accent = '#607a8a';
  const { errors } = validatePackage(t);
  for (const mode of ['light', 'dark']) {
    for (const background of ['background', 'surface']) {
      const hit = errors.find((issue) => issue.path === `tokens.color.${mode}.accent` && issue.params?.background === background);
      assert.equal(hit?.code, 'contrast', `${mode} accent on ${background}`);
      assert.equal(hit.params?.min, 4.5);
      assert.ok(Number(hit.params?.ratio) >= 3 && Number(hit.params?.ratio) < 4.5, hit.message);
    }
  }
});

test('compile: references become custom properties, assets become URLs, all scoped to the theme', () => {
  assert.deepEqual(parseRefs('a {color.primary} {asset:assets/x.svg}').map((r) => r.kind), ['color', 'asset']);
  assert.equal(toCss('0 0 4px {material.glow},{component.nav.activeBg} {radius.md}', (p) => p), '0 0 4px var(--m-glow),var(--fanous-c-nav-active-bg) var(--r-md)');
  const { theme } = fawanees();
  const t = clone(theme);
  t.id = 'night-market';
  t.components.page.style!.background = '{asset:assets/sky.svg} center/cover,{color.background}';
  const css = compilePackage(t, { assetUrl: (p) => `https://cdn.test/t/1.0.0/${p}` });
  assert.ok(css.materials.startsWith("html[data-theme='night-market']{--r-sm:6px;"));
  assert.ok(css.materials.includes('--m-page:url("https://cdn.test/t/1.0.0/assets/sky.svg") center/cover,var(--fanous-color-background)'));
  assert.ok(css.tokens.includes("html[data-theme='night-market'].dark {"));
  assert.ok(!/^:root/m.test(css.tokens), 'a served package does not touch :root');
  assert.ok(css.player.includes('--fanous-player-played: linear-gradient(90deg,#e0962a,#f4ae3a 50%,#fbc661);'));
  assert.ok(!css.css.includes('{'.repeat(2)));
});

test('compile: a token change reaches every component that references it', () => {
  const { theme } = fawanees();
  const t = clone(theme);
  t.tokens.color.dark.surfaceRaised = '#123456';
  const colors = resolvedColors(t);
  assert.equal(colors.dark.roles.surfaceRaised, '#123456');
  assert.equal(colors.dark.parts['menu.bg'], '#123456');
  assert.ok(compilePackage(t).tokens.includes('--fanous-c-menu-bg: #123456;'));
});

test('compile: bundled fonts become @font-face rules and body stacks', () => {
  const { theme } = fawanees();
  const t = clone(theme);
  t.typography.faces = [{ family: 'Reem Kufi', weight: 700, src: 'assets/fonts/reem-700.woff2' }];
  t.typography.body = { latin: ['Inter', 'system-ui'], arabic: ['Reem Kufi', 'sans-serif'] };
  const { fonts } = compilePackage(t, { assetUrl: (p) => `/x/${p}` });
  assert.ok(fonts.includes(`@font-face{font-family:'Reem Kufi';font-weight:700;font-style:normal;font-display:swap;src:url("/x/assets/fonts/reem-700.woff2") format('woff2')}`));
  assert.ok(fonts.includes(`html[data-theme='fawanees'][lang=ar] body .font-inter{font-family:'Reem Kufi',sans-serif}`));
});

test('zip: a package survives export and import, folder or root layout', async () => {
  const files = fawanees();
  const back = await zipToPackage(packageToZip(files));
  assert.deepEqual(back.theme, files.theme);
  assert.deepEqual(Object.keys(back.assets).sort(), Object.keys(files.assets).sort());
  for (const [k, v] of Object.entries(files.assets)) assert.deepEqual(back.assets[k], v);
  const root = createZip({ 'theme.json': new TextEncoder().encode(JSON.stringify(files.theme)), 'assets/a.svg': new TextEncoder().encode('<svg/>'), 'notes.txt': new Uint8Array([1]) });
  const fromRoot = await zipToPackage(root);
  assert.deepEqual(Object.keys(fromRoot.assets), ['assets/a.svg']);
});

test('zip: reads deflated entries and rejects bad archives', async () => {
  const data = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'.repeat(20));
  const deflated = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  const zip = createZip({ 'assets/a.svg': deflated });
  // Mark the entry as deflated with the real size, in both headers
  const view = new DataView(zip.buffer);
  view.setUint16(8, 8, true); view.setUint32(22, data.length, true); view.setUint32(14, crc32(data), true);
  const central = zip.length - 22 - (46 + 'assets/a.svg'.length);
  view.setUint16(central + 10, 8, true); view.setUint32(central + 24, data.length, true); view.setUint32(central + 16, crc32(data), true);
  assert.deepEqual((await readZip(zip))['assets/a.svg'], data);
  await assert.rejects(readZip(new Uint8Array(10)), /not a zip/);
  // A deflated entry that inflates past its declared size is stopped, not inflated in full
  const bomb = createZip({ 'assets/a.svg': deflated });
  const bv = new DataView(bomb.buffer);
  bv.setUint16(8, 8, true); bv.setUint32(22, 10, true);
  bv.setUint16(central + 10, 8, true); bv.setUint32(central + 24, 10, true);
  await assert.rejects(readZip(bomb), /larger than it says/);
  await assert.rejects(zipToPackage(createZip({ 'a.txt': new Uint8Array([1]) })), /no theme.json/);
});

test('duplicate and versions', () => {
  const { theme } = fawanees();
  const copy: ThemePackage = duplicatePackage(theme, 'fawanees-eid', { en: 'Eid', ar: 'عيد' }, 'admin@test');
  assert.equal(copy.kind, 'custom');
  assert.equal(copy.basedOn, `fawanees@${theme.version}`);
  assert.equal(copy.version, '1.0.0');
  // Same CSS; colours equal to a brand colour now reference it
  assert.equal(compilePackage(copy).css.replaceAll('fawanees-eid', 'fawanees').replace(/@1\.0\.0/, `@${theme.version}`), compilePackage(theme).css);
  assert.equal(unlinkedBrandColors(copy), 0);
  assert.ok(Object.values(brandUsage(copy)).reduce((a, b) => a + b, 0) > 0);
  assert.throws(() => duplicatePackage(theme, 'Bad Id', copy.name, 'x'));
  assert.equal(nextVersion([]), '1.0.0');
  assert.equal(nextVersion(['1.0.0', '1.2.0', '1.10.0']), '1.11.0');
});

test('player chrome: bar-pad-compact is optional, so packages made before it still load and compile', () => {
  const { theme, assets } = fawanees();
  const t = clone(theme) as ThemePackage;
  assert.equal((t.components.player.chrome as Record<string, string>)['bar-pad-compact'], '14px 8px 2px');
  delete (t.components.player.chrome as Record<string, string>)['bar-pad-compact'];
  assert.deepEqual(messages(validatePackage(t, { assets, builtIn: true })), []);
  const css = compilePackage(t).player;
  // Left out rather than written as "undefined": the skin falls back to bar-pad
  assert.ok(!css.includes('bar-pad-compact'), css);
  assert.ok(!css.includes('undefined'), css);
  assert.ok(css.includes('--fanous-player-bar-pad: 20px 12px 6px;'), css);
});

test('lightStyle: light-only styles compile to a :not(.dark) block after the shared one; dark keeps style', () => {
  const { theme } = fawanees();
  const css = compilePackage(theme).materials;
  const [shared, light] = css.trim().split('\n');
  assert.ok(shared.startsWith("html[data-theme='fawanees']{"));
  assert.ok(light.startsWith("html[data-theme='fawanees']:not(.dark){"), light);
  assert.ok(light.includes('--m-card:linear-gradient(var(--fanous-color-surface),var(--fanous-color-surface))'));
  assert.ok(light.includes('--m-hero:linear-gradient(var(--fanous-color-surface),var(--fanous-color-surface))'));
  // The shared block still carries the glow gradients dark mode uses
  assert.match(shared, /--m-hero:radial-gradient\(/);
  // A package without lightStyle emits no light block
  const t = clone(theme);
  for (const c of Object.values(t.components)) delete c.lightStyle;
  assert.equal(compilePackage(t).materials.trim().split('\n').length, 1);
});

test('lightStyle: a colour layer in a layered light background is refused like in style', () => {
  const { theme } = fawanees();
  const t = clone(theme);
  t.components.card.lightStyle!.background = '{color.surface}';
  assert.ok(messages(validatePackage(t)).some((e) => e.startsWith('components.card.lightStyle.background: has a colour layer')));
});

test('street: tokens per mode, the lights inlined when asked, otherwise by URL; other themes switch it off', () => {
  const { theme, assets } = fawanees();
  const inline = (p: string) => (assets[p] ? `data:image/svg+xml,${encodeURIComponent(new TextDecoder().decode(assets[p]))}` : undefined);
  const tokens = compilePackage(theme, { inlineAsset: inline }).tokens;
  const light = tokens.slice(tokens.indexOf(":not(.dark) {"));
  assert.match(light, /--fanous-street-on: 1;/);
  assert.match(light, /--fanous-street-line: #dfd4c8ff;/);
  assert.match(light, /--fanous-street-glow: 0\.1;/);
  assert.match(light, /--fanous-street-lights: url\("data:image\/svg\+xml,%3Csvg/);
  const byUrl = compilePackage(theme, { assetUrl: (p) => `/t/${p}` }).tokens;
  assert.match(byUrl, /--fanous-street-lights: url\("\/t\/assets\/street-lights-dark\.svg"\);/);
  const off = clone(theme); off.street!.enabled = false;
  assert.match(compilePackage(off).tokens, /--fanous-street-on: 0;/);
  const none = clone(theme); delete none.street;
  assert.match(compilePackage(none).tokens, /--fanous-street-on: 0;/);
  assert.doesNotMatch(compilePackage(none).tokens, /--fanous-street-line/);
});

test('street tile: built-in variants served by the apps at /fanous/street/, an uploaded package by its asset URL, shown at 2x, 1x screens get the 1x drawing (no stretch)', () => {
  const { theme } = fawanees();
  const builtIn = compilePackage(theme).tokens;
  const dark = builtIn.slice(0, builtIn.indexOf(':not(.dark) {'));
  const light = builtIn.slice(builtIn.indexOf(':not(.dark) {'));
  assert.match(dark, /--fanous-street-tile: image-set\(url\("\/fanous\/street\/street-tile-dark-1x-1\.webp"\) 1x, url\("\/fanous\/street\/street-tile-dark-1\.webp"\) 2x\);/);
  assert.match(light, /--fanous-street-tile: image-set\(url\("\/fanous\/street\/street-tile-1x-1\.webp"\) 1x, url\("\/fanous\/street\/street-tile-1\.webp"\) 2x\);/);
  // Every variant has its own token for the page to pick from
  for (let n = 1; n <= 4; n++) {
    assert.match(dark, new RegExp(`--fanous-street-tile-${n}: image-set\\(url\\("/fanous/street/street-tile-dark-1x-${n}\\.webp"\\) 1x, url\\("/fanous/street/street-tile-dark-${n}\\.webp"\\) 2x\\);`));
    assert.match(light, new RegExp(`--fanous-street-tile-${n}: image-set\\(url\\("/fanous/street/street-tile-1x-${n}\\.webp"\\) 1x, url\\("/fanous/street/street-tile-${n}\\.webp"\\) 2x\\);`));
  }
  assert.match(dark, /--fanous-street-faint: 0\.35;/);
  assert.match(light, /--fanous-street-faint: 1;/);
  const uploaded = compilePackage(theme, { assetUrl: (p) => `/t/${p}` }).tokens;
  assert.match(uploaded, /--fanous-street-tile-3: image-set\(url\("\/t\/assets\/street-tile-dark-1x-3\.webp"\) 1x, url\("\/t\/assets\/street-tile-dark-3\.webp"\) 2x\);/);
  // A package without 1x drawings (or with fewer of them) gives the 2x tile to every screen
  const only2x = clone(theme); delete only2x.street!.tile1x;
  assert.match(compilePackage(only2x).tokens, /--fanous-street-tile-2: image-set\(url\("\/fanous\/street\/street-tile-dark-2\.webp"\) 2x\);/);
  const fewer = clone(theme); fewer.street!.tile1x = { light: ['assets/street-tile-1x-1.webp'], dark: ['assets/street-tile-dark-1x-1.webp'] };
  const fewerTokens = compilePackage(fewer).tokens;
  assert.match(fewerTokens, /--fanous-street-tile-1: image-set\(url\("\/fanous\/street\/street-tile-dark-1x-1\.webp"\) 1x, /);
  assert.match(fewerTokens, /--fanous-street-tile-4: image-set\(url\("\/fanous\/street\/street-tile-dark-4\.webp"\) 2x\);/);
  const plain = clone(theme); delete plain.street!.tile;
  assert.match(compilePackage(plain).tokens, /--fanous-street-tile: none;/);
});

test('street: its art must be in the package and its colours #rrggbbaa', () => {
  const { theme, assets } = fawanees();
  const t = clone(theme);
  t.street!.lights.dark = 'assets/missing.svg';
  assert.ok(messages(validatePackage(t, { assets })).some((e) => e.startsWith('street.lights.dark: names assets/missing.svg')));
  const u = clone(theme);
  (u.street!.line as Record<string, string>).light = 'tan';
  assert.equal(validatePackage(u).ok, false);
});

test('zip: accepts only unique, relative regular-file names', async () => {
  const bytes = new Uint8Array([1]);
  for (const path of ['/theme.json', 'assets/../theme.json', 'assets//file.svg', 'assets/./file.svg']) {
    await assert.rejects(readZip(createZip({ [path]: bytes })), /archive path/);
  }

  const zip = createZip({ 'assets/link.svg': bytes });
  const central = zip.length - 22 - 46 - 'assets/link.svg'.length;
  const view = new DataView(zip.buffer);
  view.setUint16(central + 4, (3 << 8) | 20, true);
  view.setUint32(central + 38, 0o120777 << 16, true);
  await assert.rejects(readZip(zip), /regular files/);

  const duplicates = createZip({ 'one.txt': bytes, 'two.txt': bytes });
  const second = duplicates.length - 22 - 46 - 'two.txt'.length;
  duplicates.set(new TextEncoder().encode('one.txt'), second + 46);
  await assert.rejects(readZip(duplicates), /duplicate/i);
});

test('theme CSS accepts package asset references and rejects quoted image sources', () => {
  const { theme, assets } = fawanees();
  theme.components.page.style!.background = 'image-set({asset:assets/pattern.svg} 1x)';
  assert.ok(validatePackage(theme, { assets, builtIn: true }).ok);
  theme.components.page.style!.background = '{asset:assets/./pattern.svg}';
  assert.ok(validatePackage(theme, { builtIn: true }).errors.some((issue) => issue.path === 'components.page.style.background'));
  theme.components.page.style!.background = 'image-set("https://example.test/image.png" 1x)';
  assert.ok(validatePackage(theme, { assets, builtIn: true }).errors.some((issue) => issue.path === 'components.page.style.background'));
});

test('theme SVG permits local paint references and excludes stylesheet markup', () => {
  assert.equal(svgProblem('<svg xmlns="http://www.w3.org/2000/svg"><path fill="url(#paint)" /></svg>'), undefined);
  assert.ok(svgProblem('<svg xmlns="http://www.w3.org/2000/svg"><style>path { fill: red; }</style><path /></svg>'));
});

test('theme upload limits are enforced with and without Content-Length', async () => {
  const headers = new Headers();
  const small = new Blob([new Uint8Array([1, 2])]).stream();
  assert.deepEqual(await readThemeUpload({ headers, body: small }), new Uint8Array([1, 2]));
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_ZIP_BYTES));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
  });
  assert.equal(await readThemeUpload({ headers, body }), null);
  headers.set('content-length', String(MAX_ZIP_BYTES + 1));
  assert.equal(await readThemeUpload({ headers, body: null }), null);
});

test('theme SVG refuses comments, including nested comment markup', () => {
  assert.ok(svgProblem('<svg><!-- note --><path /></svg>'));
  assert.ok(svgProblem('<svg><!<!--- --><path /></svg>'));
});

test('theme SVG rejects 50,000 comment openers promptly', () => {
  const text = '<svg>' + '<!--'.repeat(50_000) + '</svg>';
  const start = performance.now();
  assert.ok(svgProblem(text));
  assert.ok(performance.now() - start < 1_000, 'comment validation should finish within one second');
});

test('theme SVG rejects oversized tag and attribute syntax within 50 ms', () => {
  const longName = '-'.repeat(100_000);
  const cases = [
    ['tag name', '<svg><g' + longName + '/></svg>'],
    ['attribute name', '<svg><g ' + longName + '="x"/></svg>'],
    ['attribute count', '<svg><g' + ' -="x"'.repeat(10_000) + '/></svg>'],
  ];
  for (const [field, text] of cases) {
    const start = performance.now();
    const problem = svgProblem(text);
    const duration = performance.now() - start;
    assert.equal(problem, 'contains unsupported SVG markup', field);
    assert.ok(duration < 50, field + ' took ' + duration.toFixed(1) + ' ms');
  }
});

test('theme SVG accepts tags with up to 64 well-formed attributes', () => {
  const attributes = Array.from({ length: 64 }, (_, i) => ' data-attribute-' + i + '="x"').join('');
  assert.equal(svgProblem('<svg><g' + attributes + '/></svg>'), undefined);
});
