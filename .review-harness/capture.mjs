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
// Production hosts for the local stack's ports: frames never show localhost, e2e or QA hosts
const PROD_HOST = { 3001: 'https://videos.alummahnow.net', 3091: 'https://admin.alummahnow.net', 3301: 'https://auth.alummahnow.net', 3302: 'https://profile.auth.alummahnow.net', 3303: 'https://admin.auth.alummahnow.net', 3401: 'https://www.alummahnow.net', 3402: 'https://cms.alummahnow.net' };
function prodUri(uri) {
  let u;
  try { u = new URL(uri); } catch { return null; }
  if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
    const host = PROD_HOST[u.port];
    return host ? host + u.pathname + u.search : null;
  }
  if (/(^|\.)(qa|stage|e2e)\./.test(u.hostname) || /e2e|example/.test(u.hostname)) return null;
  return uri;
}

async function seed(browser, me) {
  // Videos admin: one legacy category with no Arabic name
  try {
    const cols = await sql('al-ummah-now-search', `SELECT created_at, updated_at FROM video_categories LIMIT 1`);
    const c = cols[0] ?? { created_at: Date.now(), updated_at: Date.now() };
    const v = (x) => (typeof x === 'number' ? x : `'${esc(x)}'`);
    await sql('al-ummah-now-search', `INSERT OR REPLACE INTO video_categories (value, label_en, label_ar, hint, position, retired, created_at, updated_at) VALUES ('family', 'Family', '', 'Marriage, parenting and family life', (SELECT COALESCE(MAX(position), 0) + 1 FROM video_categories), 0, ${v(c.created_at)}, ${v(c.updated_at)})`);
    log('categories', JSON.stringify(await sql('al-ummah-now-search', `SELECT value, label_en, label_ar FROM video_categories ORDER BY position`)));
  } catch (e) { failures.push(`seed categories: ${e.message}`); }

  // Videos profile (the admin user page reads it): a seeded profile's shape, with this identity
  try {
    let bucket = null, keys = [];
    for (const b of ['profiles', 'profiles-preview', 'al-ummah-now-profiles']) {
      const r = await fetch(`${CTRL}/__stack/r2/${b}?prefix=`);
      if (r.ok) { const j = await r.json(); if (j.keys?.length) { bucket = b; keys = j.keys; break; } }
    }
    if (!bucket) throw new Error('no profiles bucket');
    const src = await (await fetch(`${CTRL}/__stack/r2/${bucket}/${encodeURIComponent(keys[0].key ?? keys[0])}`)).json();
    const now = new Date().toISOString();
    const swap = (o) => {
      if (Array.isArray(o)) return [];
      const out = {};
      for (const [k, v] of Object.entries(o)) {
        if (/^displayNameLocalized$/.test(k)) out[k] = { en: ME.name, ar: 'يوسف رحمن' };
        else if (/^bio$/.test(k)) out[k] = '';
        else if (/^bioLocalized$/.test(k)) out[k] = { en: '', ar: '' };
        else if (/^(id|userId|ownerId)$/.test(k)) out[k] = me.id;
        else if (/^displayName$|^name$/.test(k)) out[k] = ME.name;
        else if (/userName|handle/i.test(k)) out[k] = 'yusufrahman';
        else if (/email/i.test(k)) out[k] = ME.email;
        else if (/^(createdAt|updatedAt)$/.test(k)) out[k] = typeof v === 'number' ? Date.now() : now;
        else if (/avatar|banner|picture/i.test(k)) continue;
        else if (Array.isArray(v)) out[k] = [];
        else if (v && typeof v === 'object') out[k] = swap(v);
        else out[k] = v;
      }
      return out;
    };
    const mine = swap(src);
    const put = await fetch(`${CTRL}/__stack/r2/${bucket}/${encodeURIComponent(me.id)}`, { method: 'PUT', body: JSON.stringify(mine), headers: { 'content-type': 'application/json' } });
    log('profile', bucket, put.status, JSON.stringify(mine).slice(0, 300));
  } catch (e) { failures.push(`seed profile: ${e.message}`); }

  // CMS: sign in again now that the videos profile exists, so the CMS session carries the name
  // (the CMS reads names from the videos profile at sign-in; /sso/login clears the old session first)
  try {
    const c = await browser.newContext({ storageState: me.state });
    const p = await c.newPage();
    await p.goto(`${CMS}/sso/login?return=%2F`).catch(() => {});
    await passIssuer(p, (u) => u.port === '3402' && !u.pathname.startsWith('/sso'));
    await p.waitForLoadState('networkidle').catch(() => {});
    const header = (await p.locator('header').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
    log('cms re-sign-in', header.slice(0, 200));
    if (!header.includes(ME.name)) failures.push(`cms name missing from the header: ${header.slice(0, 160)}`);
    me.state = await c.storageState();
    await c.close();
  } catch (e) { failures.push(`cms re-sign-in: ${e.message}`); }

  // Auth: real-looking client names; most have Arabic, two are missing it
  try {
    const rows = await sql('al-ummah-now-d1', `SELECT id, name, metadata, redirect_uris FROM oauth_clients`);
    log('clients', JSON.stringify(rows.map((r) => [r.id, r.name, r.metadata])));
    const AR = {
      client_admin_dashboard: 'لوحة الإدارة', client_api_service: 'خدمة الواجهة البرمجية', client_mobile_app: '', client_web_app: 'تطبيق الويب',
      '109a1087-6626-40f7-8a7f-7f42f83f4f30': 'الملف الشخصي', [AUTH_ADMIN_CLIENT]: 'إدارة الحسابات', [WEB_CLIENT]: 'المرئيات', [ADMIN_WEB_CLIENT]: 'إدارة المرئيات',
      'da8c93f8-5cef-4a01-806a-950fe2c5b43d': 'واجهة الإدارة البرمجية', 'b1770235-e4b6-42f3-9eb4-3c03ca111b02': 'واجهة المرئيات البرمجية', 'adea61f1-5720-44cd-9e61-18dbf3aee72e': 'خادم الاتصال المباشر',
      'd34701ed-03de-43f8-95a8-91cd1e1874bb': 'الأمة الآن (الموقع)', 'd06fd65a-5b79-45bc-8bfd-a856b8502330': '', '567a2cbc-dab8-4d5c-9437-a9e61c7120f5': 'تطبيق المشاهدة (iOS / أندرويد)',
      '111648c6-24e6-4c35-8bcf-f50ab5c0d96d': 'تطبيق المشاهدة (التلفاز)', 'f97abe68-ef61-41b6-bf08-d86650cc7cb3': 'تطبيق المشاهدة (سطح المكتب)', '6f8073c6-754b-4d63-bf80-0546214e0d62': 'الاستوديو (iOS / أندرويد)',
      '950e2b3b-6353-4472-affe-7c1f57f4e6a4': 'الاستوديو (سطح المكتب)', 'd7464de8-363d-4fc1-b1af-7c71653f0afc': 'إدارة المرئيات (طلبات الإشراف)', '81f2bb95-15c6-4896-b414-be2c24155a74': 'مواقع الأمة الآن',
      '95adb86e-fdfb-4955-984b-347aa16a5023': 'الأمة الآن - الإدارة (iOS)', '6a65d365-1352-4ffa-922f-4053d461ac3a': 'الأمة الآن - الإدارة (macOS)', '288b80b9-ecc6-4927-8b5a-bded5aa00e55': 'الأمة الآن - الإدارة (Windows)',
      '6634c4c9-a80d-4961-9427-d997349f8ea2': 'الأمة الآن - الإدارة (أندرويد)', 'cf0d26c6-4cd1-4bbf-8247-c63a5d417b15': 'أدوات الإدارة (سطح المكتب)',
    };
    for (const r of rows) {
      const ar = AR[r.id] ?? '';
      const name = r.id === WEB_CLIENT ? 'Videos' : r.name;
      let uris = [];
      try { uris = JSON.parse(r.redirect_uris || '[]'); } catch {}
      const real = [...new Set(uris.map(prodUri).filter(Boolean))];
      await sql('al-ummah-now-d1', `UPDATE oauth_clients SET name='${esc(name)}', redirect_uris='${esc(JSON.stringify(real))}', metadata=json_set(COALESCE(NULLIF(metadata, ''), '{}'), '$.name_ar', '${esc(ar)}') WHERE id='${esc(r.id)}'`).catch((e) => failures.push(`client ${r.id}: ${e.message}`));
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
    const list = await (await fetch(`${API}/api/videos?limit=50`)).json();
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
    // The local snapshot holds a signed CDN URL, which the CMS turns into a /thumb link only on an
    // https site; give it the same image unsigned (the fake CDN serves this video's title card)
    const thumb = String(vid.thumbnail_url ?? vid.thumbnailUrl ?? (JSON.stringify(vid).match(/https:\/\/vz-[^"]+?\.(?:jpg|webp)[^"]*/) ?? [''])[0]);
    log('timeline thumb source', thumb.slice(0, 160));
    let plain = '';
    try { const t = new URL(thumb); t.search = ''; plain = /bcdn_token/.test(t.pathname) ? '' : t.toString(); } catch {}
    if (!plain) throw new Error(`no usable thumbnail for ${vid.id}: ${thumb.slice(0, 120)}`);
    for (let i = 0; i < 40; i++) {
      const rows = await sqlAny(['al-ummah-now-cms', 'cms'], `SELECT snapshot FROM video_snapshots WHERE kind='video' AND ref_id='${esc(vid.id)}'`);
      if (rows[0]?.snapshot) break;
      await page.waitForTimeout(500);
    }
    await sqlAny(['al-ummah-now-cms', 'cms'], `UPDATE video_snapshots SET snapshot=json_set(snapshot, '$.thumbnail_url', '${esc(plain)}') WHERE kind='video' AND ref_id='${esc(vid.id)}'`);
    log('timeline thumb', plain, JSON.stringify(await sqlAny(['al-ummah-now-cms', 'cms'], `SELECT snapshot FROM video_snapshots WHERE kind='video' AND ref_id='${esc(vid.id)}'`)).slice(0, 300));
  } catch (e) { failures.push(`seed timeline: ${e.message}`); }
  await ctx.close();
}

// ---------- capture ----------
async function overflow(page) {
  return page.evaluate(() => {
    const d = document.documentElement;
    if (d.scrollWidth <= d.clientWidth + 1) return null;
    const wide = [...document.querySelectorAll('body *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > d.clientWidth + 1 || r.left < -1); })
      .filter((el) => ![...el.children].some((c) => { const r = c.getBoundingClientRect(); return r.right > d.clientWidth + 1 || r.left < -1; }))
      .slice(0, 6).map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)} [${Math.round(el.getBoundingClientRect().left)},${Math.round(el.getBoundingClientRect().right)}] ${(el.textContent || '').trim().slice(0, 40)}`);
    return { scrollWidth: d.scrollWidth, clientWidth: d.clientWidth, wide };
  });
}

async function frame(page, name, caption, combo) {
  await page.waitForTimeout(400);
  await page.evaluate(() => document.fonts?.ready);
  const file = `${name}--${combo.lang}--${combo.device}--${combo.mode}.png`;
  const over = await overflow(page);
  await page.screenshot({ path: join(OUT, file), fullPage: false, animations: 'disabled', caret: 'hide' });
  manifest.push({ file, scene: name, caption, ...combo, url: page.url().replace(/[?&]?(code|state)=[^&]*/g, ''), overflow: over });
  if (over) failures.push(`${file}: page scrolls sideways (${over.scrollWidth} > ${over.clientWidth}) ${JSON.stringify(over.wide)}`);
  log('frame', file, over ? 'OVERFLOW' : '');
}

async function into(locator) {
  await locator.first().waitFor({ timeout: 20_000 });
  await locator.first().evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
}

async function withCombo(browser, me, combo, fn) {
  const ctx = await browser.newContext({
    storageState: me.state,
    ignoreHTTPSErrors: true, // the browser proxy answers faked CDN hosts with a throwaway certificate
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
      await page.getByRole('tab', { name: /^(Details|التفاصيل)$/ }).click();
      await page.waitForTimeout(600);
      await into(page.getByRole('tablist'));
      await frame(page, 'a3-theme', 'Accounts admin → Themes: name, description and site title in both languages', c);
    },
  },
  selectAccount: {
    // OpenAuth's own chooser answers prompt=select_account here; the multi-account /select-account page needs a browser session this stack does not make
    variants: [],
    langs: ['ar', 'en'],
    async run(page, c) {
      const u = new URL(`${AUTH}/authorize`);
      u.searchParams.set('client_id', WEB_CLIENT);
      u.searchParams.set('redirect_uri', 'http://localhost:3001/api/callback');
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', 'openid profile email');
      u.searchParams.set('state', `review${Date.now()}`);
      u.searchParams.set('prompt', 'select_account');
      await page.goto(u.href);
      if (await page.locator('input[name="password"]').count()) {
        await page.locator('input[name="email"]').fill(ME.email);
        await page.locator('input[name="password"]').fill(ME.password);
        await submit(page);
        await page.waitForTimeout(3000);
        await page.goto(u.href);
      }
      await page.waitForURL((x) => x.pathname === '/select-account', { timeout: 20_000 });
      if (c.lang === 'ar') {
        const x = new URL(page.url());
        x.searchParams.set('lang', 'ar');
        await page.goto(x.href);
      }
      await page.locator('h1').first().waitFor({ timeout: 20_000 });
      await frame(page, 'a4-select-account', 'Sign-in account chooser: the app named in the page language', c);
    },
  },
  // CMS
  timeline: {
    variants: ['before', 'after'],
    async run(page, c, me) {
      await page.goto(`${CMS}/timeline?lang=${c.lang}&mode=${c.mode}`);
      const row = page.locator('li.tl-row').first();
      // The title card must have loaded: a broken or missing thumbnail fails the capture
      const img = row.locator('.vthumb img').first();
      await img.waitFor({ timeout: 15_000 });
      await img.evaluate((el) => (el.complete ? null : new Promise((r) => { el.onload = el.onerror = r; })));
      if (!(await img.evaluate((el) => el.naturalWidth > 0))) throw new Error(`timeline thumbnail did not load: ${await img.getAttribute('src')}`);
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

const browser = await chromium.launch({ proxy: { server: 'http://127.0.0.1:3191', bypass: 'localhost,127.0.0.1' } });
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
