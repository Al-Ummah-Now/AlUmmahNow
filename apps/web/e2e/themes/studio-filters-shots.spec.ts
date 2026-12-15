import { test, expect, type Page } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import sharp from 'sharp';
import { applyTheme, LANGS, localGet, MODES, mockApi, signIn, THEMES } from './harness';

/**
 * Owner review shots of the Studio list filters' selected state (local only: SHOTS=1): every
 * built-in theme, dark and light, English and Arabic, desktop and phone. Each frame also runs axe
 * (WCAG 2.2 AA) on the filter bar, so a selected filter that reads but fails contrast is a failure.
 */
test.skip(!process.env.SHOTS, 'review shots only');
/** The local mock API (playwright.themes.config.ts MOCK_API) */
const MOCK_API = `http://127.0.0.1:${process.env.MOCK_API_PORT || 3158}`;
const OUT = process.env.SHOTS_DIR || 'test-results-themes/studio-filters';

interface Case {
  id: string;
  path: string;
  /** The filter bar axe checks */
  region: string;
  phoneOnly?: boolean;
  desktopOnly?: boolean;
  /** A menu is open in the frame: keep the pointer and focus where act left them, or it closes */
  menuOpen?: boolean;
  /** A desktop width other than the project's (the narrowest desktop is 768 px) */
  width?: number;
  /** Features the mock's GET /api/me/features turns on for this case */
  features?: Record<string, boolean>;
  /** Clicks that set a filter after load (filters kept in component state, not the URL) */
  act?: (page: Page) => Promise<void>;
}

/**
 * WCAG 1.4.11: the edge that marks a selected filter must reach 3:1 against what is around it. Read
 * from the frame's pixels: the strongest pixel within the first CSS pixel inside the start edge (a box that
 * starts mid device pixel puts its first sample on the page and the next on the antialiased one), at
 * mid height (clear of the rounded corners), against the pixel 3 px outside it.
 */
async function edgeContrast(page: Page, png: Buffer, region: string): Promise<string[]> {
  const boxes = await page.locator(`${region} .aun-filter:is([aria-pressed=true],[data-active=true])`).evaluateAll((els) => els
    .filter((el) => (el as HTMLElement).offsetParent !== null)
    .map((el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width, label: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40) }; }));
  const dpr = await page.evaluate(() => devicePixelRatio);
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const px = (x: number, y: number) => { const i = (Math.round(y * dpr) * info.width + Math.round(x)) * 3; return [data[i], data[i + 1], data[i + 2]]; };
  const lin = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const lum = (c: number[]) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
  const ratio = (a: number[], b: number[]) => { const [hi, lo] = [lum(a), lum(b)].sort((p, q) => q - p); return (hi + 0.05) / (lo + 0.05); };
  const out: string[] = [];
  for (const b of boxes) {
    if (b.y < 0 || b.y * dpr >= info.height) continue;
    const outside = px(b.x * dpr - 3 * dpr, b.y);
    const best = Math.max(...Array.from({ length: Math.ceil(dpr) + 1 }, (_, i) => ratio(px(b.x * dpr + i, b.y), outside)));
    if (best < 3) out.push(`edge ${best.toFixed(2)}:1 "${b.label}"`);
  }
  return out;
}

/** The submenu item is really shown: the point at its centre hits it (not clipped by, or under, its parent menu). */
async function expectOnTop(page: Page, testId: string) {
  const hit = await page.getByTestId(testId).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!top && (top === el || el.contains(top));
  });
  expect(hit, `${testId} is clipped or covered`).toBe(true);
}

const CASES: Case[] = [
  // Published selected, filters set (visibility, type, duration, language; category stays Any), sort off Newest
  // and the caption-title toggle on; uploaded=30d is the new date filter (the old build ignores it)
  { id: 'videos-filters-set', path: '/studio/c1/content/videos?visibility=public&type=videos&duration=medium&language=ar&uploaded=30d&sort=views&hasTitleSuggestion=true', region: '[data-testid=studio-videos]' },
  // The owner's two layout frames: three chips (status + two filters) on one line, and nothing set
  { id: 'videos-filters-three', path: '/studio/c1/content/videos?status=drafts&visibility=public&uploaded=30d', region: '[data-testid=studio-videos]' },
  // The same three at the narrowest desktop width: the bar may wrap there, the search placeholder never clips
  { id: 'videos-filters-three-768', path: '/studio/c1/content/videos?status=drafts&visibility=public&uploaded=30d', region: '[data-testid=studio-videos]', desktopOnly: true, width: 768 },
  // Has duplicates: its chip, and each row's reason chips with the link to its group's comparison
  { id: 'videos-duplicates', path: '/studio/c1/content/videos?duplicates=true', region: '[data-testid=studio-videos]' },
  // Nothing set: every select at "Any", so a set one is told apart
  { id: 'videos-filters-none', path: '/studio/c1/content/videos', region: '[data-testid=studio-videos]' },
  // Processing tab on a phone: the filters collapse behind "Filters", which counts the ones set
  { id: 'videos-processing-collapsed', path: '/studio/c1/content/videos?status=processing&visibility=public&type=videos', region: '[data-testid=studio-videos]', phoneOnly: true },
  // The new Needs attention list: mixed statuses, a reason chip per problem, each a link to its fix
  { id: 'videos-needs-attention', path: '/studio/c1/content/videos?status=needs_attention', region: '[data-testid=studio-videos]' },
  // Filter → Status open: All first, every status with its count, the chosen one checked
  { id: 'videos-status-menu', path: '/studio/c1/content/videos?status=drafts', region: 'body', desktopOnly: true, menuOpen: true, act: async (page) => {
    await page.getByTestId('studio-filter-add').click();
    await page.getByTestId('studio-filter-status').hover();
    await expect(page.getByTestId('studio-status-drafts')).toHaveAttribute('aria-checked', 'true');
    // Focused the way Radix does (preventScroll), so no menu scrolls under the frame
    await page.getByTestId('studio-status-drafts').evaluate((el) => (el as HTMLElement).focus({ preventScroll: true }));
    await expectOnTop(page, 'studio-status-drafts');
  } },
  // "Filter" open on Visibility: the one place every filter is added from
  { id: 'videos-filter-menu', path: '/studio/c1/content/videos?visibility=public', region: 'body', desktopOnly: true, menuOpen: true, act: async (page) => {
    await page.getByTestId('studio-filter-add').click();
    const sub = page.getByTestId('studio-filter-visibility');
    await sub.hover();
    await expect(page.getByTestId('studio-filter-visibility-public')).toBeVisible();
    // Focused the way Radix does (preventScroll), so no menu scrolls under the frame
    await page.getByTestId('studio-filter-visibility-public').evaluate((el) => (el as HTMLElement).focus({ preventScroll: true }));
    await expectOnTop(page, 'studio-filter-visibility-public');
  } },
  // Phone: the one Filters sheet, with its count and every choice pressed or not
  { id: 'videos-filter-sheet', path: '/studio/c1/content/videos?type=shorts&uploaded=7d&language=en', region: '[data-testid=studio-videos-filter-sheet]', phoneOnly: true, act: async (page) => {
    await page.getByTestId('studio-videos-filters-toggle').click();
    await expect(page.getByTestId('studio-videos-filter-sheet')).toBeVisible();
  } },
  { id: 'shorts-suggestions-chips', path: '/studio/c1/content/shorts-suggestions', region: 'main', features: { shortsSuggest: true }, act: async (page) => {
    await page.getByTestId('short-suggestions-length-short').click();
    await expect(page.getByTestId('short-suggestions-length-short')).toHaveAttribute('aria-pressed', 'true');
  } },
  { id: 'comments-filter-on', path: '/studio/c1/comments', region: 'main', act: async (page) => {
    await page.getByTestId('studio-comments-filter-noreply').click();
    await expect(page.getByTestId('studio-comments-filter-noreply')).toHaveAttribute('aria-pressed', 'true');
  } },
];

for (const c of CASES) for (const lang of LANGS) {
  test(`${c.id} ${lang}`, async ({ page, context, baseURL }, info) => {
    test.skip(!!c.phoneOnly && info.project.name !== 'phone', 'phone only');
    test.skip(!!c.desktopOnly && info.project.name === 'phone', 'desktop only');
    test.setTimeout(300_000);
    await localGet(context.request, `${MOCK_API}/__fixtures/reset`);
    if (c.features) await context.request.post(`${MOCK_API}/__fixtures/features`, { data: c.features, headers: { connection: 'close' } });
    await signIn(context, baseURL!, { channel: true });
    await mockApi(page);
    // Fixture thumbnails live on a fake host; serve them from the mock so rows show real art.
    await page.route('https://img.example.test/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      const res = await context.request.get(`${MOCK_API}${path.replace(/^\/avatar\//, '/thumb/')}`);
      return route.fulfill({ status: res.status(), contentType: 'image/svg+xml', body: await res.body() });
    });
    if (c.width) await page.setViewportSize({ width: c.width, height: page.viewportSize()?.height ?? 800 });
    await page.goto(`/${lang}${c.path}`);
    await page.waitForLoadState('networkidle').catch(() => {});
    await expect(page.locator('#page-content')).toBeVisible();
    // Signed in, no environment pill: a Studio frame never shows a signed-out header
    await expect(page.locator('.aun-env')).toHaveCount(0);
    await expect(page.locator('header').getByText(/^(Sign in|تسجيل الدخول)$/)).toHaveCount(0);
    await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation-duration:0s!important;animation-delay:0s!important;caret-color:transparent!important}' });
    if (c.act) await c.act(page);
    // The owner's layout rule (docs/studio/VIDEO-FILTERS.md): on desktop the Videos bar is one line with
    // up to three active chips: every visible control of the bar starts on the same row
    const bar = page.getByTestId('studio-videos-filter-bar');
    // Row thumbnails keep their 96px box (a w-full thumbnail ate the title and widened the RTL page)
    const thumbs = await page.getByTestId('studio-video-thumb').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().width)));
    expect(thumbs.filter((w) => w !== 96), `${c.id} (${lang}): row thumbnail widths ${thumbs.join(',')}`).toEqual([]);
    // The title beside the thumbnail keeps room for words (768px once squeezed it to "Patien / ce in…")
    const titles = await page.getByTestId('studio-video-thumb').evaluateAll((els) => els.map((el) => Math.round((el.nextElementSibling as HTMLElement).getBoundingClientRect().width)));
    expect(titles.filter((w) => w < 160), `${c.id} (${lang}): row title widths ${titles.join(',')}`).toEqual([]);
    // No browser broken-image icon anywhere in the frame (a failed image must show its fallback)
    const broken = await page.locator('img').evaluateAll((els) => (els as HTMLImageElement[]).filter((e) => e.complete && e.naturalWidth === 0 && e.getBoundingClientRect().width > 0).map((e) => e.src));
    expect(broken, `${c.id} (${lang}): broken images`).toEqual([]);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${c.id} (${lang}): page scrolls sideways by ${overflow}px`).toBeLessThanOrEqual(0);
    // The placeholder fits the search box (a clipped "Search your…" reads as broken), at every width
    const search = page.getByTestId('studio-videos-search');
    if (c.path.includes('/content/videos') && await search.isVisible()) {
      const fit = await search.evaluate((el) => {
        const input = el as HTMLInputElement; const cs = getComputedStyle(input);
        const ctx = document.createElement('canvas').getContext('2d')!; ctx.font = cs.font;
        const room = input.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        return { text: input.placeholder, need: Math.ceil(ctx.measureText(input.placeholder).width), room: Math.floor(room) };
      });
      expect(fit.need, `${c.id} (${lang}): placeholder "${fit.text}" needs ${fit.need}px, has ${fit.room}px`).toBeLessThanOrEqual(fit.room);
    }
    if (info.project.name !== 'phone' && !c.width && c.path.includes('/content/videos') && await bar.locator('[data-testid^=studio-filter-chip-]').count() <= 3) {
      const boxes = await bar.locator(':scope > div > *, :scope > div > .md\\:contents > *')
        .evaluateAll((els) => els.map((el) => ({ r: el.getBoundingClientRect(), id: el.getAttribute('data-testid') || el.className.slice(0, 24) }))
          .filter((b) => b.r.width > 0).map((b) => ({ mid: Math.round(b.r.top + b.r.height / 2), w: Math.round(b.r.width), id: b.id })));
      const mids = boxes.map((b) => b.mid);
      expect(Math.max(...mids) - Math.min(...mids), `${c.id} (${lang}): the filter bar wraps ${JSON.stringify(boxes)} in ${await bar.evaluate((el) => el.clientWidth)}px`).toBeLessThanOrEqual(4);
    }
    const findings: string[] = [];
    for (const mode of ['dark', 'light'] as const satisfies readonly (typeof MODES)[number][]) for (const theme of THEMES) {
      await applyTheme(page, theme, mode);
      if (!c.menuOpen) {
        await page.mouse.move(0, 0);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      }
      await page.waitForTimeout(250);
      const png = await page.screenshot({ path: `${OUT}/${c.id}-${theme}-${mode}-${lang}-${info.project.name}.png` });
      if (process.env.SHOTS_EDGES) for (const f of await edgeContrast(page, png, c.region)) findings.push(`${theme} ${mode}: ${f}`);
      const axe = await new AxeBuilder({ page }).include(c.region).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      for (const v of axe.violations) for (const n of v.nodes) findings.push(`${theme} ${mode}: ${v.id} ${n.target.join(' ')}`);
    }
    expect(findings, `axe on ${c.id} (${lang}):\n${findings.join('\n')}`).toEqual([]);
  });
}
