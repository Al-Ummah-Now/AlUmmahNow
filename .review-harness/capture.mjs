// Review frames for the "Translate buttons" group (scratch branch only, never merged).
// Runs from apps/web (its @playwright/test) against the booted local stack. VARIANT=before|after|after2244.
import { chromium } from '@playwright/test';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const VARIANT = process.env.VARIANT ?? 'after';
const OUT = join(process.env.OUT_DIR ?? '/tmp/frames', VARIANT);
mkdirSync(OUT, { recursive: true });
const CTRL = 'http://127.0.0.1:3190';
const ADMIN = 'http://localhost:3091';
const AUTH = 'http://localhost:3301';
const AUTHADMIN = 'http://localhost:3303';
const CMS = 'http://localhost:3402';
const API = 'http://localhost:3086';
const WEB_CLIENT = 'f0de3c30-0304-4ac4-86d6-1e185dec0439';
const ADMIN_WEB_CLIENT = 'a24e39de-601d-463b-b50d-37a0a94e986b';
const AUTH_ADMIN_CLIENT = '1448ed27-39a6-417d-b4c8-07f881e81269';
const ME = { name: 'Yusuf Rahman', email: 'yusuf.rahman@example.com', password: `Rv-${Math.random().toString(36).slice(2)}-Kx9!` };
const DEVICES = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const manifest = [];
const failures = [];
const log = (...a) => console.log('[capture]', ...a);

async function sql(db, q) {
  const r = await fetch(`${CTRL}/__stack/d1/${db}`, { method: 'POST', body: q });
  const t = await r.text();
  if (!r.ok) throw new Error(`SQL ${db} ${r.status}: ${t.slice(0, 300)} :: ${q.slice(0, 200)}`);
  return JSON.parse(t).results;
}
async function sqlAny(dbs, q) {
  let last;
  for (const db of dbs) {
    try { return await sql(db, q); } catch (e) { last = e; }
  }
  throw last;
}
const esc = (s) => String(s).replace(/'/g, "''");

async function code(email) {
  for (let i = 0; i < 60; i++) {
    const list = await (await fetch(`${CTRL}/__fake/resend/emails`)).json();
    const mine = list.filter((m) => JSON.stringify(m.to ?? '').toLowerCase().includes(email));
    const last = mine.at(-1);
    if (last) {
      const text = `${last.text ?? ''} ${String(last.html ?? '').replace(/<[^>]+>/g, ' ')}`;
      const m = text.match(/\b(\d{6})\b/);
      if (m) return m[1];
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('no sign-up code email');
}

async function submit(page) {
  await page.locator('button[data-component="button"]:not([type="button"])').first().click();
}

/** Picks the account on the issuer's selector when it shows, else waits for the app. */
async function passIssuer(page, until) {
  for (let i = 0; i < 40; i++) {
    const u = new URL(page.url());
    if (until(u)) return;
    if (u.port === '3301' && u.pathname === '/select-account') {
      await page.locator('button, a').filter({ hasText: ME.email }).first().click().catch(() => {});
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`stuck at ${page.url()}`);
}

async function signUpAndIn(browser) {
  const ctx = await browser.newContext({ baseURL: ADMIN });
  const page = await ctx.newPage();
  await page.goto('/login');
  await page.waitForURL((u) => u.href.startsWith(AUTH), { timeout: 60_000 });
  await page.click('a:has-text("Register")');
  await page.locator('input[name="email"]').fill(ME.email);
  await page.locator('input[name="password"]').fill(ME.password);
  await page.locator('input[name="repeat"]').fill(ME.password);
  await submit(page);
  await page.locator('input[name="code"]').waitFor({ timeout: 30_000 });
  await page.locator('input[name="code"]').fill(await code(ME.email));
  await submit(page);
  await page.waitForURL((u) => u.pathname === '/access-denied' || u.pathname.startsWith('/dashboard'), { timeout: 60_000 });
  await ctx.close();

  const users = await sql('al-ummah-now-d1', `SELECT id FROM users WHERE lower(email)='${ME.email}'`);
  const id = users[0].id;
  await sql('al-ummah-now-d1', `UPDATE users SET name='${esc(ME.name)}' WHERE id='${id}'`);
  for (const role of ['role_admin', 'role_super_admin']) {
    await sql('al-ummah-now-d1', `INSERT OR IGNORE INTO rbac_user_roles (user_id, role_id, tenant_id, assigned_at, assigned_by) VALUES ('${id}', '${role}', 'default', unixepoch()*1000, 'review-capture')`).catch((e) => log('role', role, e.message));
  }

  const ctx2 = await browser.newContext({ baseURL: ADMIN });
  const p2 = await ctx2.newPage();
  await p2.goto('/login');
  await p2.waitForURL((u) => u.href.startsWith(AUTH), { timeout: 60_000 });
  await p2.locator('input[name="email"]').fill(ME.email);
  await p2.locator('input[name="password"]').fill(ME.password);
  await submit(p2);
  await passIssuer(p2, (u) => u.port === '3091' && !u.pathname.startsWith('/login') && !u.pathname.startsWith('/api/callback'));
  log('admin-web signed in at', p2.url());
  // The Auth admin and the CMS sign in through the same issuer session
  await p2.goto(`${AUTHADMIN}/`);
  await passIssuer(p2, (u) => u.port === '3303' && !u.pathname.startsWith('/login') && !u.pathname.startsWith('/auth'));
  log('auth-admin signed in at', p2.url());
  await p2.goto(`${CMS}/sso/login?return=%2F`).catch(() => {});
  await passIssuer(p2, (u) => u.port === '3402' && !u.pathname.startsWith('/sso')).catch((e) => log('cms sign-in', e.message));
  log('cms at', p2.url());
  const state = await ctx2.storageState();
  await ctx2.close();
  return { id, state };
}

// ---------- data the frames show ----------
async function seed(browser, me) {
  // Videos admin: one legacy category with no Arabic name
  try {
    const cols = await sql('al-ummah-now-search', `SELECT created_at, updated_at FROM video_categories LIMIT 1`);
    const c = cols[0] ?? { created_at: Date.now(), updated_at: Date.now() };
    const v = (x) => (typeof x === 'number' ? x : `'${esc(x)}'`);
    await sql('al-ummah-now-search', `INSERT OR REPLACE INTO video_categories (value, label_en, label_ar, hint, position, retired, created_at, updated_at) VALUES ('family', 'Family', '', 'Marriage, parenting and family life', (SELECT COALESCE(MAX(position), 0) + 1 FROM video_categories), 0, ${v(c.created_at)}, ${v(c.updated_at)})`);
    log('categories', JSON.stringify(await sql('al-ummah-now-search', `SELECT value, label_en, label_ar FROM video_categories ORDER BY position`)));
  } catch (e) { failures.push(`seed categories: ${e.message}`); }

  // Auth: real-looking client names; most have Arabic, two are missing it
  try {
    const rows = await sql('al-ummah-now-d1', `SELECT id, name, metadata FROM oauth_clients`);
    log('clients', JSON.stringify(rows.map((r) => [r.id, r.name, r.metadata])));
    const named = {
      [WEB_CLIENT]: ['Videos', 'المرئيات'],
      [ADMIN_WEB_CLIENT]: ['Videos admin', 'إدارة المرئيات'],
      [AUTH_ADMIN_CLIENT]: ['Accounts admin', 'إدارة الحسابات'],
    };
    const byName = [
      [/profile/i, ['Your account', 'حسابك']],
      [/cms|content/i, ['Content studio', '']],
      [/www|site|ui/i, ['Website', 'الموقع']],
      [/desktop/i, ['Desktop app', 'تطبيق سطح المكتب']],
      [/android/i, ['Android app', 'تطبيق أندرويد']],
      [/apple|ios|mac/i, ['Apple apps', 'تطبيقات أبل']],
      [/studio/i, ['Studio', 'الاستوديو']],
      [/status/i, ['Status page', '']],
    ];
    for (const r of rows) {
      let pair = named[r.id] ?? byName.find(([re]) => re.test(`${r.name} ${r.id}`))?.[1];
      if (!pair) pair = [r.name, ''];
      if (VARIANT === 'before') pair = [pair[0], pair[1]];
      await sql('al-ummah-now-d1', `UPDATE oauth_clients SET name='${esc(pair[0])}', metadata=json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.name_ar', '${esc(pair[1])}') WHERE id='${esc(r.id)}'`);
    }
  } catch (e) { failures.push(`seed clients: ${e.message}`); }

  // CMS: an English page and its empty Arabic twin; a home timeline video with an English title only
  const ctx = await browser.newContext({ storageState: me.state });
  const page = await ctx.newPage();
  try {
    await page.goto(`${CMS}/`);
    const key = `ramadan-${Date.now()}`;
    const blocks = [
      { id: 'hero', type: 'hero', eyebrow: 'Ramadan 1448', title: 'Ramadan nights, live', subtitle: 'Taraweeh and the nightly reminder, streamed from the masjid every night.', background: 'gradient', height: 'm', buttons: [{ label: 'Watch live', url: '/live/', variant: 'primary' }] },
      { id: 'cta', type: 'cta', heading: "This week's khutbah", text: 'Listen again or share it with family.', label: 'Watch now', url: '/videos/', appearance: { width: 'full', tone: 'night', align: 'center' } },
    ];
    const mk = async (locale, slug, title, b) => {
      const res = await page.request.post(`${CMS}/api/data/entity/pages`, { data: { slug, locale, translation_key: key, title, summary: '', blocks: b, status: 'draft', publish_at: null }, headers: { origin: CMS } });
      const text = await res.text();
      if (res.status() !== 201) throw new Error(`page ${locale}: ${res.status()} ${text.slice(0, 300)}`);
      return JSON.parse(text).data.id;
    };
    me.enPage = await mk('en', 'ramadan-nights', 'Ramadan nights', blocks);
    me.arPage = await mk('ar', 'ramadan-nights', 'ليالي رمضان', []);
    log('cms pages', me.enPage, me.arPage);
  } catch (e) { failures.push(`seed cms pages: ${e.message}`); }
  try {
    const list = await (await fetch(`${API}/api/videos?limit=20`)).json();
    const find = (o) => (Array.isArray(o) && o[0]?.id && o[0]?.title ? o : o && typeof o === 'object' ? Object.values(o).map(find).find(Boolean) : null);
    const vids = find(list) ?? [];
    log('videos', JSON.stringify(vids.slice(0, 6).map((v) => [v.id, v.title])));
    const vid = vids.find((v) => /tafsir/i.test(v.title)) ?? vids[0];
    if (!vid) throw new Error('no public video');
    me.videoId = vid.id;
    me.videoTitle = vid.title;
    const res = await page.request.post(`${CMS}/admin/api/timeline/videos`, { data: { kind: 'video', ref_id: vid.id, locale: 'all' }, headers: { origin: CMS } });
    log('timeline add', res.status(), (await res.text()).slice(0, 200));
    await sqlAny(['al-ummah-now-cms', 'cms'], `UPDATE timeline_entries SET title_override='Tafsir of Surat al-Kahf, part one' WHERE ref_id='${esc(vid.id)}'`);
  } catch (e) { failures.push(`seed timeline: ${e.message}`); }
  await ctx.close();
}

// ---------- capture ----------
async function overflow(page) {
  return page.evaluate(() => {
    const d = document.documentElement;
    return d.scrollWidth > d.clientWidth + 1 ? { scrollWidth: d.scrollWidth, clientWidth: d.clientWidth } : null;
  });
}

async function frame(page, name, caption, combo) {
  await page.waitForTimeout(400);
  await page.evaluate(() => document.fonts?.ready);
  const file = `${name}--${combo.lang}--${combo.device}--${combo.mode}.png`;
  const over = await overflow(page);
  await page.screenshot({ path: join(OUT, file), fullPage: false, animations: 'disabled', caret: 'hide' });
  manifest.push({ file, scene: name, caption, ...combo, url: page.url().replace(/[?&]?(code|state)=[^&]*/g, ''), overflow: over });
  if (over) failures.push(`${file}: page scrolls sideways (${over.scrollWidth} > ${over.clientWidth})`);
  log('frame', file, over ? 'OVERFLOW' : '');
}

async function into(locator) {
  await locator.first().waitFor({ timeout: 20_000 });
  await locator.first().evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
}

async function withCombo(browser, me, combo, fn) {
  const ctx = await browser.newContext({
    storageState: me.state,
    viewport: DEVICES[combo.device],
    deviceScaleFactor: 2,
    isMobile: combo.device === 'phone',
    hasTouch: combo.device === 'phone',
    colorScheme: combo.mode,
    locale: combo.lang === 'ar' ? 'ar' : 'en-US',
    timezoneId: 'America/New_York',
  });
  await ctx.addCookies([
    { name: 'admin_locale', value: combo.lang, domain: 'localhost', path: '/' },
    { name: 'admin_theme', value: combo.mode, domain: 'localhost', path: '/' },
  ]);
  const page = await ctx.newPage();
  try {
    await fn(page);
  } catch (e) {
    const tag = `${combo.scene}--${combo.lang}--${combo.device}--${combo.mode}`;
    failures.push(`${tag}: ${e.message.split('\n')[0]}`);
    await page.screenshot({ path: join(OUT, `ERROR-${tag}.png`) }).catch(() => {});
    writeFileSync(join(OUT, `ERROR-${tag}.html`), await page.content().catch(() => ''));
  } finally {
    await ctx.close();
  }
}

const L = (lang, en, ar) => (lang === 'ar' ? ar : en);
const q = (lang) => (lang === 'ar' ? '?lang=ar' : '');

const SCENES = {
  // Videos admin
  categories: {
    variants: ['before', 'after'],
    async run(page, c, me) {
      await page.goto(`${ADMIN}/categories`);
      const row = page.getByTestId('category-row').filter({ hasText: 'Family' });
      await into(row);
      if (VARIANT === 'after') await into(page.getByTestId('translate-missing'));
      await frame(page, 'v1-categories', 'Videos admin → Categories: a category with no Arabic name', c);
      if (VARIANT === 'after' && c.mode === 'dark') {
        await page.getByTestId('translate-missing-run').click();
        await page.getByTestId('translate-missing-review').waitFor({ timeout: 30_000 });
        await into(page.getByTestId('translate-missing-review'));
        await frame(page, 'v1b-categories-review', 'Translate missing: the suggestion waits for review before saving', c);
      }
    },
  },
  newsletter: {
    variants: ['before', 'after'],
    async run(page, c) {
      await page.goto(`${ADMIN}/newsletter`);
      const editor = page.getByTestId('newsletter-editor');
      await editor.waitFor({ timeout: 30_000 });
      await page.waitForTimeout(1500);
      await page.locator('[data-testid="newsletter-subject_en"], [data-testid="newsletter-subject-en"]').first().fill('Ramadan timetable and nightly lessons');
      await page.locator('[data-testid="newsletter-body_en"], [data-testid="newsletter-body-en"]').first().fill('Assalamu alaykum. The Ramadan timetable is ready, with the nightly lessons after taraweeh.');
      await into(editor);
      await frame(page, 'v2-newsletter', 'Newsletter: English written, Arabic still empty', c);
      if (VARIANT === 'after' && c.mode === 'dark') {
        await page.getByTestId('newsletter-subject-translate-en').click();
        await page.getByTestId('newsletter-subject-status').filter({ hasText: /./ }).waitFor({ timeout: 30_000 });
        await page.getByTestId('newsletter-body-translate-en').click();
        await page.waitForTimeout(2500);
        await into(editor);
        await frame(page, 'v2b-newsletter-translated', 'After Translate: Arabic filled in, to check before saving', c);
      }
    },
  },
  captionReset: {
    variants: ['before', 'after2244'],
    async run(page, c, me) {
      await page.goto(`${ADMIN}/users/${me.id}`);
      const usage = page.getByTestId('caption-minutes-usage');
      await into(usage);
      await frame(page, 'v3-caption-reset', 'User page → Caption minutes: the date the monthly minutes reset (viewer in New York)', c);
    },
  },
  // Auth admin
  clients: {
    variants: ['before', 'after'],
    async run(page, c) {
      await page.goto(`${AUTHADMIN}/clients${q(c.lang)}`);
      await page.locator('h2').first().waitFor({ timeout: 30_000 });
      await page.waitForTimeout(800);
      await frame(page, 'a1-clients', 'Accounts admin → Clients: apps listed with their English and Arabic names', c);
      if (VARIANT === 'after') {
        await page.goto(`${AUTHADMIN}/clients${q(c.lang)}${c.lang === 'ar' ? '&' : '?'}missing=ar`);
        await page.waitForTimeout(800);
        await frame(page, 'a1b-clients-missing', 'Filter: apps missing an Arabic name, with Translate missing', c);
        if (c.mode === 'dark') {
          await page.getByRole('button', { name: /Translate missing|ترجم الناقص/ }).click();
          await page.getByRole('dialog').waitFor({ timeout: 20_000 });
          await page.waitForTimeout(2500);
          await frame(page, 'a1c-clients-review', 'Translate missing: suggestions to review, then save', c);
        }
      }
    },
  },
  newClient: {
    variants: ['before', 'after'],
    async run(page, c) {
      await page.goto(`${AUTHADMIN}/clients${q(c.lang)}`);
      await page.getByRole('button', { name: /Add Client|إضافة عميل/ }).click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor({ timeout: 20_000 });
      const first = dialog.locator('input[type="text"], input:not([type])').first();
      await first.fill('Masjid display');
      await page.waitForTimeout(400);
      await frame(page, 'a2-new-client', 'Add client: the name in English and Arabic', c);
      if (VARIANT === 'after' && c.mode === 'dark') {
        await dialog.getByRole('button', { name: /Translate to Arabic|ترجم إلى العربية/ }).first().click();
        await page.waitForTimeout(2500);
        await frame(page, 'a2b-new-client-translated', 'After Translate: the Arabic name filled in, to check', c);
      }
    },
  },
  theme: {
    variants: ['before', 'after'],
    async run(page, c) {
      await page.goto(`${AUTHADMIN}/themes${q(c.lang)}`);
      const link = page.locator('a[href*="/themes/"]').filter({ hasNotText: /new|جديد/i }).first();
      await link.waitFor({ timeout: 30_000 });
      const href = await link.getAttribute('href');
      const u = new URL(href, AUTHADMIN);
      if (c.lang === 'ar') u.searchParams.set('lang', 'ar');
      await page.goto(u.href);
      await page.waitForTimeout(1200);
      const pair = page.locator('fieldset').first();
      await into(pair);
      await frame(page, 'a3-theme', 'Accounts admin → Themes: name, description and site title in both languages', c);
    },
  },
  selectAccount: {
    variants: ['before', 'after'],
    langs: ['ar', 'en'],
    async run(page, c) {
      const u = new URL(`${AUTH}/select-account`);
      u.searchParams.set('client_id', WEB_CLIENT);
      u.searchParams.set('redirect_uri', 'http://localhost:3001/api/callback');
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('state', 'review');
      if (c.lang === 'ar') u.searchParams.set('lang', 'ar');
      await page.goto(u.href);
      await page.locator('h1').first().waitFor({ timeout: 20_000 });
      await frame(page, 'a4-select-account', 'Sign-in account chooser: the app named in the page language', c);
    },
  },
  // CMS
  timeline: {
    variants: ['before', 'after'],
    async run(page, c, me) {
      await page.goto(`${CMS}/timeline?lang=${c.lang}&mode=${c.mode}`);
      const row = page.locator('li.tl-row').filter({ hasText: me.videoTitle ?? 'Tafsir' });
      await into(row.locator('input, fieldset').last());
      await frame(page, 'c1-timeline', 'CMS → Home timeline: a video\'s "Title on the site"', c);
      if (VARIANT === 'after') {
        await page.goto(`${CMS}/timeline?lang=${c.lang}&mode=${c.mode}&missing=1`);
        await page.waitForTimeout(800);
        if (c.mode === 'dark') {
          await page.locator('[data-tl-translate-missing]').click();
          await page.waitForTimeout(3000);
        }
        const row2 = page.locator('li.tl-row').first();
        await into(row2.locator('fieldset, input').last());
        await frame(page, c.mode === 'dark' ? 'c1b-timeline-translated' : 'c1b-timeline-missing', c.mode === 'dark' ? 'Missing a language → Translate missing: the Arabic title filled in, to check and save' : 'Missing a language: the entries without an Arabic title', c);
      }
    },
  },
  pageBuilder: {
    variants: ['before', 'after'],
    async run(page, c, me) {
      if (!me.arPage) throw new Error('no CMS page');
      await page.goto(`${CMS}/pages/${me.arPage}?lang=${c.lang}&mode=${c.mode}`);
      await page.locator('[data-builder-open]').click();
      await page.locator('[data-copy-from]').waitFor({ timeout: 20_000 });
      await into(page.locator('[data-copy-from]'));
      await frame(page, 'c2-page-builder', 'CMS → Arabic page with no blocks yet: copy the English page\'s blocks', c);
      if (c.mode === 'dark' && c.device === 'desktop') {
        if (VARIANT === 'after') await page.locator('[data-copy-translate]').click();
        else await page.locator('[data-copy-from]').click();
        const confirm = page.getByRole('dialog').getByRole('button').filter({ hasText: /Copy|Replace|انسخ|استبدل|نسخ/ });
        if (await confirm.count()) await confirm.first().click().catch(() => {});
        await page.waitForTimeout(4000);
        await into(page.locator('ol[data-k=blocks] > li.blk').first());
        await frame(page, 'c2b-page-builder-copied', VARIANT === 'after' ? 'Copy and translate: the blocks arrive in Arabic, to check' : 'Copy: the blocks arrive in English, to retype by hand', c);
      }
    },
  },
};

const browser = await chromium.launch();
let me;
try {
  me = await signUpAndIn(browser);
  log('signed in as', me.id);
  await seed(browser, me);
  for (const [scene, def] of Object.entries(SCENES)) {
    if (!def.variants.includes(VARIANT)) continue;
    for (const mode of ['dark', 'light']) {
      for (const lang of def.langs ?? ['en', 'ar']) {
        for (const device of ['desktop', 'phone']) {
          const combo = { scene, lang, device, mode, variant: VARIANT };
          await withCombo(browser, me, combo, (page) => def.run(page, combo, me));
        }
      }
    }
  }
} catch (e) {
  failures.push(`fatal: ${e.stack ?? e.message}`);
} finally {
  await browser.close();
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({ variant: VARIANT, identity: { name: ME.name, email: ME.email }, frames: manifest, failures }, null, 2));
  for (const f of failures) { log('FAIL', f); appendFileSync(join(OUT, 'failures.txt'), `${f}\n`); }
}
