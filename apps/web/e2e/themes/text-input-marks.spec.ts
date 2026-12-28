import { expect, test, type Page } from '@playwright/test';
import { applyTheme, mockApi, signIn, THEMES } from './harness';

/**
 * THEME-INPUT-MARKS: a text input clips what stands outside its line, and its hint what stands outside the first font's
 * line, so the marks of Arabic letters were cut (the hamza of «أضف وسمًا»). In each kind of text input the letters are
 * as high as the same text outside an input, hint and typed, in every theme (each has its own Arabic font), and the
 * inputs keep their height.
 */
const TEXTS = ['أضف وسمًا', 'أُصول', 'إِيمان', 'إِلى آخِرِ حُجَّة'];
const INPUTS = [
  { kind: 'tag', height: 32, html: '<div class="tag-box"><div class="tag-box-input"><input id="probe"></div></div>' },
  { kind: 'field', height: 44, html: '<input id="probe" class="f-input">' },
  { kind: 'small', height: 44, html: '<input id="probe" class="flex min-h-9 w-full rounded-md border px-3 py-1 text-sm">' },
  { kind: 'contact', height: 48, html: '<input id="probe" class="ct-input">' },
  { kind: 'header', height: 38, html: '<div class="ah"><div class="ah-search aun-search"><div class="aun-search-field"><input id="probe" class="aun-search-input"></div></div></div>' },
  // straight in the pill (the CMS): with height:100% Chrome dropped the line height of typed text there
  { kind: 'header-plain', height: 38, html: '<div class="ah"><div class="ah-search aun-search"><input id="probe" class="aun-search-input" type="search"></div></div>' },
];
// Only the paint is made plain, so the letters can be measured: white on black
const PLAIN = `#marks{position:fixed;top:0;left:0;right:0;height:140px;z-index:99999;padding:24px;background:#000}
  #marks *{background:#000!important;border-color:#000!important;box-shadow:none!important;outline:0!important}
  #marks #probe#probe#probe#probe{color:#fff!important}#marks #probe#probe#probe#probe::placeholder{color:#fff!important;opacity:1!important}`;

/** Height of the letters drawn in the box, in device pixels. */
async function letters(page: Page, decoder: Page): Promise<number> {
  const png = (await page.locator('#marks').screenshot({ animations: 'disabled', caret: 'hide' })).toString('base64');
  return decoder.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const { data: px, width, height } = ctx.getImageData(0, 0, img.width, img.height);
    let top = -1, bottom = -1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (px[(y * width + x) * 4] > 110) { if (top < 0) top = y; bottom = y; break; }
    return top < 0 ? 0 : bottom - top + 1;
  }, png);
}

test.use({ deviceScaleFactor: 3 });

for (const theme of THEMES) {
  test(`Arabic marks are whole in text inputs: ${theme}`, async ({ page, context, baseURL }, info) => {
    test.setTimeout(300_000);
    await signIn(context, baseURL!);
    await mockApi(page);
    // The page that loads contact.css; the other styles are on every page
    await page.goto('/ar/contact');
    await applyTheme(page, theme, 'dark');
    const decoder = await context.newPage();
    const faults: string[] = [];
    // The tag field close up, for a person to look at, when TAG_SHOTS names a folder
    if (process.env.TAG_SHOTS) {
      await page.evaluate((texts) => {
        const box = document.createElement('div');
        box.id = 'marks';
        box.style.cssText = 'position:fixed;top:80px;left:12px;width:300px;z-index:99999;padding:12px;display:grid;gap:8px;background:var(--fanous-color-background)';
        box.innerHTML = `<div class="tag-box"><div class="tag-box-input"><input placeholder="${texts[0]}"></div></div>${texts.slice(1, 3).map((t) => `<div class="tag-box"><div class="tag-box-input"><input value="${t}"></div></div>`).join('')}`;
        document.body.append(box);
      }, TEXTS);
      await page.evaluate(() => document.fonts.ready);
      await page.locator('#marks').screenshot({ path: `${process.env.TAG_SHOTS}/${info.project.name}-close-up-${theme}.png` });
    }
    for (const { kind, html, height } of INPUTS) for (const text of TEXTS) for (const how of ['placeholder', 'value']) {
      const box = await page.evaluate(([h, t, a, css]) => {
        document.getElementById('marks')?.remove();
        const marks = document.createElement('div');
        marks.id = 'marks';
        marks.innerHTML = `<style>${css}</style>${h}`;
        document.body.append(marks);
        const input = document.getElementById('probe')!;
        input.setAttribute(a, t);
        // The tag input's line stands out of its row by its margins: the row is what keeps its height
        return (input.closest<HTMLElement>('.tag-box-input') ?? input).offsetHeight;
      }, [html, text, how, PLAIN]);
      await page.evaluate(() => document.fonts.ready);
      const drawn = await letters(page, decoder);
      // The same text in the same font, on a line of its own that clips nothing
      await page.evaluate((t) => {
        const input = document.getElementById('probe')!;
        const line = document.createElement('div');
        line.textContent = t;
        const { fontFamily, fontSize, fontWeight } = getComputedStyle(input);
        Object.assign(line.style, { fontFamily, fontSize, fontWeight, lineHeight: '70px', color: '#fff' });
        input.closest('#marks')!.append(line);
        input.style.setProperty('display', 'none', 'important');
      }, text);
      const whole = await letters(page, decoder);
      expect(whole, 'the text is drawn').toBeGreaterThan(10);
      // One device pixel is rounding
      if (drawn < whole - 1) faults.push(`${kind} ${how} «${text}»: ${drawn} of ${whole} pixels`);
      if (Math.abs(box - height) > 0.5) faults.push(`${kind}: ${box}px high, not ${height}px`);
    }
    expect(faults).toEqual([]);
  });
}
