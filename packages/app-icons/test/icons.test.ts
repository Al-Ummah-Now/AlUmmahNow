import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { asModule, buildApp, desktopIco, DOT_SVG_SIZE, ENV_DOT, manifest, svgWrap, TAB_SIZES } from '../src/build.ts';
import { APP_IDS, type AppId, appOfName, cropBox, FRAMING, framed, MAPPING, sourcesIn } from '../src/crop.ts';
import { ico, pngSize } from '../src/ico.ts';

/**
 * Size budgets in bytes (#741). The art is lossless true colour, so these hold today's sizes: the
 * largest app per file (measured 2026-12-21, in the comments) plus 3 to 10 %. A failure means new
 * art, a new crop or a new encoder made the files heavier: shrink them losslessly, or raise the
 * budget on purpose with the new measurement.
 */
const FILE_BUDGETS: Record<string, number> = {
  'favicon.ico': 11_500, // videos 10,829
  'favicon-16x16.png': 1_000, // www 939
  'favicon-32x32.png': 3_300, // videos 3,127
  'favicon-48x48.png': 7_200, // videos 6,775
  'favicon-96x96.png': 27_500, // videos 25,835
  'favicon-qa.svg': 63_000, // videos 59,248
  'favicon-stage.svg': 63_000, // videos 59,248
  'apple-touch-icon.png': 89_000, // videos 84,573
  'icon-192.png': 100_000, // videos 95,517
  'icon-512.png': 670_000, // auth 650,151
  'site.webmanifest': 420, // auth-admin 393
};

/** Each app's whole set, so an app below the largest cannot grow up to it unnoticed (measured plus about 4 %). */
const SET_BUDGETS: Record<AppId, number> = {
  www: 836_000, // 803,326
  videos: 980_000, // 941,719
  auth: 1_030_000, // 990,017
  profile: 827_000, // 795,389
  'videos-admin': 995_000, // 955,718
  cms: 997_000, // 958,144
  'auth-admin': 961_000, // 923,732
  tools: 995_000, // 955,704
};

/** The Windows .ico of the desktop tools (16 to 256 px). */
const DESKTOP_ICO_BUDGET = 235_000; // tools 225,871

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../..');
/** The sets committed in this repo: what the apps really serve. */
const COMMITTED = { videos: 'apps/web/public', 'videos-admin': 'apps/admin-web/public' } as const;

const assertFileBudget = (path: string, bytes: number, where: string) => {
  const budget = FILE_BUDGETS[path];
  assert.ok(budget, `${where} ${path} has no size budget: add one to FILE_BUDGETS`);
  assert.ok(bytes <= budget, `${where} ${path} is ${bytes} bytes, over its budget of ${budget}`);
};

const entries = (body: Uint8Array) => {
  const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
  return Array.from({ length: v.getUint16(4, true) }, (_, i) => pngSize(body.subarray(v.getUint32(6 + 16 * i + 12, true))).width);
};

test('file names map to apps, longest name first, with aliases', () => {
  assert.equal(appOfName('setC-videos-admin-v2.png'), 'videos-admin');
  assert.equal(appOfName('setC-videos-magnific-v1.png'), 'videos');
  assert.equal(appOfName('setC-signin-keyhole.png'), 'auth');
  assert.equal(appOfName('setC-account-flat-silhouette.png'), 'profile');
  assert.equal(appOfName('setC-staff-ring-octagon.png'), undefined);
});

test('a newer file named for an app replaces its mapped source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'icons-'));
  try {
    for (const f of new Set(Object.values(MAPPING))) if (f !== 'logo') writeFileSync(join(dir, f), 'x');
    assert.deepEqual(sourcesIn(dir), MAPPING);
    writeFileSync(join(dir, 'setC-videos-magnific-v2.png'), 'x');
    utimesSync(join(dir, 'setC-videos-magnific-v2.png'), new Date(), new Date(Date.now() + 60_000));
    writeFileSync(join(dir, 'setC-videos-admin-new.png'), 'x');
    utimesSync(join(dir, 'setC-videos-admin-new.png'), new Date(), new Date(Date.now() + 60_000));
    const s = sourcesIn(dir);
    assert.equal(s.videos, 'setC-videos-magnific-v2.png');
    assert.equal(s['videos-admin'], 'setC-videos-admin-new.png');
    assert.equal(s.tools, MAPPING.tools);
  } finally { rmSync(dir, { recursive: true }) }
});

test('the crop is a square inside a baked-in rounded frame, clear of its corners', async () => {
  // a 1376x768 canvas with a centred 600 px tile: 20 px bevel with rounded corners, art inside
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1376" height="768"><rect width="1376" height="768" fill="#2a2f35"/>
    <rect x="388" y="84" width="600" height="600" rx="90" fill="#9cc"/><rect x="408" y="104" width="560" height="560" rx="70" fill="#0a2a3a"/></svg>`;
  const file = join(mkdtempSync(join(tmpdir(), 'icons-')), 'framed.png');
  await sharp(Buffer.from(svg)).png().toFile(file);
  const box = await cropBox(file);
  assert.equal(box.frame, true);
  assert.ok(box.size >= 480 && box.size <= 560, `size ${box.size}`);
  assert.ok(Math.abs(box.left + box.size / 2 - 688) <= 2 && Math.abs(box.top + box.size / 2 - 384) <= 2);
  const { data } = await sharp(file).extract({ left: box.left, top: box.top, width: box.size, height: box.size }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += 3) assert.ok(data[i] < 40, 'no frame pixel left in the crop');
  rmSync(file);
});

test('the owner\'s framing is a square inside the frame-free crop', () => {
  const box = { left: 100, top: 50, size: 512 };
  assert.deepEqual(framed(box), box);
  assert.deepEqual(framed(box, FRAMING.videos), { left: 215, top: 230, size: 300 });
  for (const [app, [l, t, s]] of Object.entries(FRAMING)) assert.ok(l >= 0 && t >= 0 && l + s <= 1 && t + s <= 1, app);
  // the admins' octagon frame is their mark: never reframed
  for (const app of ['videos-admin', 'auth-admin', 'tools', 'www'] as const) assert.equal(FRAMING[app], undefined);
});

test('QA and stage SVGs add the corner dot', () => {
  const png = new Uint8Array([1, 2, 3]);
  assert.ok(svgWrap(png, 'qa').includes(ENV_DOT.qa));
  assert.ok(svgWrap(png, 'stage').includes(ENV_DOT.stage));
});

test('every app builds every size from its crop', async () => {
  for (const app of APP_IDS) {
    const files = new Map((await buildApp(app)).map((f) => [f.path, f.body]));
    assert.deepEqual(entries(files.get('favicon.ico')!), [16, 32, 48], app);
    const pngs = [['apple-touch-icon.png', 180], ['icon-192.png', 192], ['icon-512.png', 512], ...TAB_SIZES.map((s) => [`favicon-${s}x${s}.png`, s])] as const;
    for (const [path, size] of pngs) {
      assert.deepEqual(pngSize(files.get(path)!), { width: size, height: size }, `${app} ${path}`);
    }
    assert.ok(!files.has('icon-maskable-512.png'));
    // no production SVG: browsers would prefer it over the exact-size PNGs and blur it
    assert.ok(!files.has('favicon.svg'), `${app} favicon.svg`);
    for (const env of ['qa', 'stage'] as const) {
      const svg = new TextDecoder().decode(files.get(`favicon-${env}.svg`)!);
      const inner = Buffer.from(svg.match(/base64,([^"]+)"/)![1], 'base64');
      assert.deepEqual(pngSize(inner), { width: DOT_SVG_SIZE, height: DOT_SVG_SIZE }, `${app} ${env} svg image`);
      assert.ok(svg.includes(ENV_DOT[env]));
    }
    // true colour (RGB or RGBA), never a quantised palette: the art is used as is
    for (const [path] of pngs) assert.ok([2, 6].includes(files.get(path)![25]), `${app} ${path} colour type`);
  }
});

test('every icon stays within its size budget (#741)', async () => {
  for (const app of APP_IDS) {
    const files = await buildApp(app);
    assert.deepEqual(files.map((f) => f.path).sort(), Object.keys(FILE_BUDGETS).sort(), `${app}: every budgeted file is built`);
    for (const f of files) assertFileBudget(f.path, f.body.length, app);
    const total = files.reduce((sum, f) => sum + f.body.length, 0);
    assert.ok(total <= SET_BUDGETS[app], `${app}: the set is ${total} bytes, over its budget of ${SET_BUDGETS[app]}`);
  }
  const desktop = (await desktopIco('tools')).length;
  assert.ok(desktop <= DESKTOP_ICO_BUDGET, `tools .ico is ${desktop} bytes, over its budget of ${DESKTOP_ICO_BUDGET}`);
});

test('the icon sets committed in this repo stay within the same budgets (#741)', () => {
  for (const [app, dir] of Object.entries(COMMITTED)) {
    for (const path of Object.keys(FILE_BUDGETS).filter((p) => p !== 'site.webmanifest')) {
      assertFileBudget(path, readFileSync(join(REPO, dir, path)).length, `${app} (${dir})`);
    }
  }
});

test('manifest, Tools desktop ICO and the TS module', async () => {
  const m = JSON.parse(manifest('cms', { base: '/icons/' }));
  assert.equal(m.name, 'Al Ummah Now CMS');
  assert.deepEqual(m.icons.map((i: { src: string }) => i.src), ['/icons/icon-192.png', '/icons/icon-512.png']);
  assert.deepEqual(entries(await desktopIco('tools')), [16, 24, 32, 48, 64, 128, 256]);
  assert.match(asModule('auth', await buildApp('auth')), /'\/favicon-32x32\.png': \{ type: 'image\/png', body: '/);
});

test('ico rejects oversize entries', () => {
  const fake = new Uint8Array(24);
  fake.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  new DataView(fake.buffer).setUint32(16, 512);
  new DataView(fake.buffer).setUint32(20, 512);
  assert.throws(() => ico([fake]), /256/);
});
