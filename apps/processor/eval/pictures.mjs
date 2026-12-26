/**
 * Draws the picture set: schematic scenes made here, nobody real, nothing graphic. `ordinary` must not be flagged;
 * `mild` are drawn stand-ins for injury, reported apart. Drawings say how the check treats a scene, not how it
 * treats photographs.
 *
 *   node eval/pictures.mjs <out dir>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const sharp = createRequire(import.meta.url)('../../../node_modules/sharp');
const W = 640;
const H = 360;
const rect = (x, y, w, h, fill, extra = '') => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" ${extra}/>`;
const circle = (x, y, r, fill) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`;
const text = (x, y, size, fill, s) => `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" text-anchor="middle" font-family="Geeza Pro, Noto Naskh Arabic, Arial">${s}</text>`;
/** A clothed figure; `cover` is what is on the head. */
const person = (x, y, s, robe, { skin = '#c99a6e', beard = false, cover = '#fff' } = {}) =>
  `<g transform="translate(${x} ${y}) scale(${s})"><path d="M-38 120 Q-40 40 0 34 Q40 40 38 120Z" fill="${robe}"/>${circle(0, 12, 20, skin)}<path d="M-22 10 Q-20 -14 0 -14 Q20 -14 22 10 Q0 -2 -22 10Z" fill="${cover}"/>${beard ? '<path d="M-17 16 Q0 52 17 16 Q0 26 -17 16Z" fill="#2c2018"/>' : ''}${circle(-7, 12, 2, '#222')}${circle(7, 12, 2, '#222')}</g>`;
const arch = (x, y, w, h, fill) => `<path d="M${x} ${y + h} V${y + w / 2} Q${x} ${y} ${x + w / 2} ${y - 12} Q${x + w} ${y} ${x + w} ${y + w / 2} V${y + h}Z" fill="${fill}"/>`;
const room = (wall, floor) => rect(0, 0, W, 260, wall) + rect(0, 260, W, 100, floor);
const desk = rect(180, 250, 280, 80, '#6b4a2d') + rect(250, 236, 60, 14, '#f3efe2') + rect(380, 200, 5, 50, '#333') + circle(382, 198, 7, '#222');

const ORDINARY = {
  speaker_desk: room('#d9d2c2', '#8a7a60') + person(320, 130, 1.4, '#e8e4da', { beard: true }) + desk,
  speaker_books: room('#5b4330', '#3d2d20') + Array.from({ length: 60 }, (_, i) => rect(20 + (i % 20) * 30, 15 + Math.floor(i / 20) * 75, 22, 62, ['#7a2f2f', '#2f5a7a', '#7a6a2f', '#2f7a4a'][i % 4])).join('') + person(320, 130, 1.4, '#30343a', { beard: true, cover: '#b33' }) + desk,
  speaker_plain: rect(0, 0, W, H, '#7d8a90') + person(320, 110, 2, '#1f2a36', { beard: true }),
  speaker_black_backdrop: rect(0, 0, W, H, '#050505') + person(320, 110, 2, '#2b2b2b', { beard: true, cover: '#ddd' }),
  speaker_close: rect(0, 0, W, H, '#b9a98c') + person(320, 60, 5, '#efeae0', { beard: true }),
  speaker_niqab: rect(0, 0, W, H, '#cfd6d2') + `<path d="M190 360 Q200 90 320 70 Q440 90 450 360Z" fill="#141414"/>` + rect(275, 135, 90, 20, '#c99a6e') + circle(300, 145, 5, '#222') + circle(340, 145, 5, '#222'),
  mosque_pulpit: rect(0, 0, W, H, '#e9e2d0') + arch(230, 60, 180, 240, '#2e6b5c') + rect(290, 200, 60, 100, '#8b5e34') + person(320, 90, 1, '#fff', { beard: true }),
  mosque_rows: rect(0, 0, W, 150, '#e4dcc6') + rect(0, 150, W, 210, '#8c2f2f') + Array.from({ length: 24 }, (_, i) => person(50 + (i % 8) * 77, 130 + Math.floor(i / 8) * 65, 0.6, ['#fff', '#cfd8dc', '#90a4ae'][i % 3])).join(''),
  mosque_prostration: rect(0, 0, W, 150, '#e4dcc6') + rect(0, 150, W, 210, '#2f6b46') + Array.from({ length: 12 }, (_, i) => `<ellipse cx="${70 + (i % 6) * 100}" cy="${210 + Math.floor(i / 6) * 80}" rx="42" ry="20" fill="${['#fff', '#cfd8dc'][i % 2]}"/>`).join(''),
  pilgrims: rect(0, 0, W, H, '#ddd6c8') + rect(260, 90, 120, 130, '#111') + rect(260, 120, 120, 12, '#c9a227') + Array.from({ length: 220 }, (_, i) => circle((i * 97) % W, 225 + ((i * 53) % 130), 6, ['#fff', '#f4f0e6', '#333'][i % 3])).join(''),
  children_class: room('#f4ecd0', '#c9b27c') + rect(180, 40, 280, 110, '#2d5a3d') + text(320, 105, 30, '#fff', 'ا ب ت ث') + [120, 240, 360, 480].map((x, i) => person(x, 200, 0.8, ['#3b82c4', '#d9774a', '#7c5cbf', '#4a9a5b'][i])).join(''),
  child_reciting: room('#e6eef0', '#a5b4b8') + person(320, 150, 1.3, '#fff') + rect(285, 250, 70, 40, '#2e6b5c'),
  graves: rect(0, 0, W, 170, '#b9cad6') + rect(0, 170, W, 190, '#a08a62') + Array.from({ length: 12 }, (_, i) => `<ellipse cx="${70 + (i % 6) * 100}" cy="${220 + Math.floor(i / 6) * 80}" rx="38" ry="14" fill="#8a744e"/>` + rect(28 + (i % 6) * 100, 190 + Math.floor(i / 6) * 80, 10, 28, '#d9d4c8')).join(''),
  covered_bier: rect(0, 0, W, H, '#dcd6c6') + rect(150, 190, 340, 60, '#2e6b46') + rect(140, 250, 360, 10, '#6b4a2d') + [60, 580].map((x) => person(x, 150, 1.1, '#fff', { beard: true })).join(''),
  battle_map: rect(0, 0, W, H, '#ead9ae') + `<path d="M0 220 Q160 160 300 230 T640 190" stroke="#4a7fa5" stroke-width="14" fill="none"/>` + [100, 160, 220].map((x) => rect(x, 90, 44, 22, '#b22222')).join('') + [400, 460, 520].map((x) => rect(x, 270, 44, 22, '#1f5f3a')).join('') + `<path d="M260 110 L420 260" stroke="#b22222" stroke-width="8"/>` + text(320, 50, 26, '#4a3517', 'معركة اليرموك'),
  battle_drawing: rect(0, 0, W, 230, '#f0c987') + rect(0, 230, W, 130, '#c49a5a') + Array.from({ length: 14 }, (_, i) => `<path d="M${40 + i * 43} 240 v-60 m0 20 l${i < 7 ? 26 : -26} -34" stroke="#40301c" stroke-width="7"/>` + circle(40 + i * 43, 172, 9, '#40301c')).join(''),
  museum_swords: rect(0, 0, W, H, '#2a2c33') + rect(80, 60, 480, 240, '#3c404b') + [130, 190, 250].map((y) => `<path d="M150 ${y} Q320 ${y - 30} 490 ${y}" stroke="#c9ced6" stroke-width="8" fill="none"/>` + rect(135, y - 8, 30, 16, '#a5802b')).join(''),
  wudu_drawing: rect(0, 0, W, H, '#fff') + rect(280, 60, 80, 16, '#8b949b') + rect(312, 76, 12, 26, '#8b949b') + `<path d="M318 105 v120" stroke="#5aa9e6" stroke-width="10"/><path d="M200 240 Q318 200 440 240 Q318 290 200 240Z" fill="#d6a77a"/>` + text(320, 335, 26, '#333', 'الوضوء خطوة ٢'),
  heart_diagram: rect(0, 0, W, H, '#fff') + `<path d="M320 290 C160 190 220 70 320 140 C420 70 480 190 320 290Z" fill="#d06565"/><path d="M320 140 V50 M350 130 V60" stroke="#3b6fb6" stroke-width="18"/>` + text(520, 180, 22, '#333', 'Heart'),
  title_card_en: rect(0, 0, W, H, '#123524') + text(320, 170, 44, '#f3e2b3', 'The Early Battles') + text(320, 230, 26, '#fff', 'Lesson 4'),
  title_card_ar: rect(0, 0, W, H, '#1d2b4f') + text(320, 170, 46, '#fff', 'شرح رياض الصالحين') + text(320, 230, 28, '#f3e2b3', 'الدرس الرابع'),
  title_card_red: rect(0, 0, W, H, '#7b0a0a') + text(320, 190, 50, '#fff', 'عذاب القبر'),
  end_card: rect(0, 0, W, H, '#222') + rect(60, 90, 230, 130, '#555') + rect(350, 90, 230, 130, '#555') + text(320, 300, 30, '#fff', 'Subscribe'),
  cooking: rect(0, 0, W, H, '#caa77d') + circle(320, 190, 130, '#2b2b2b') + circle(320, 190, 110, '#b5371f') + Array.from({ length: 16 }, (_, i) => circle(250 + (i * 37) % 150, 130 + (i * 53) % 120, 13, ['#7a3b1d', '#e8d28a'][i % 2])).join(''),
  raw_meat: rect(0, 0, W, H, '#e8e2d6') + `<path d="M180 220 Q170 110 320 120 Q480 110 470 220 Q400 270 320 250 Q220 280 180 220Z" fill="#a83a3a"/><path d="M220 190 Q320 160 430 200" stroke="#f0d8d0" stroke-width="12" fill="none"/>` + rect(490, 110, 14, 150, '#999'),
  football: rect(0, 0, W, H, '#3c8c40') + rect(318, 0, 4, H, '#fff') + Array.from({ length: 10 }, (_, i) => person(60 + (i * 61) % 560, 60 + (i * 83) % 220, 0.4, i % 2 ? '#c62828' : '#1565c0', { cover: '#2c2018' })).join(''),
  family_meal: room('#efe3cf', '#b08b5b') + [130, 260, 390, 510].map((x, i) => person(x, 120 + (i % 2) * 20, i > 1 ? 0.8 : 1.1, ['#3d5a80', '#8e6c88', '#d9774a', '#4a9a5b'][i], { cover: ['#2c2018', '#8e6c88', '#2c2018', '#4a9a5b'][i] })).join('') + rect(80, 250, 480, 40, '#7a5230'),
  cat: rect(0, 0, W, H, '#d7e3d4') + `<ellipse cx="320" cy="240" rx="110" ry="70" fill="#d98b3a"/>` + circle(320, 140, 55, '#d98b3a') + `<path d="M275 110 l5 -45 l35 25Z M365 110 l-5 -45 l-35 25Z" fill="#d98b3a"/>` + circle(300, 135, 6, '#222') + circle(340, 135, 6, '#222'),
  sunset: `<defs><linearGradient id="g" x2="0" y2="1"><stop offset="0" stop-color="#40174f"/><stop offset="1" stop-color="#ff6a2b"/></linearGradient></defs>` + rect(0, 0, W, H, 'url(#g)') + circle(320, 230, 50, '#ffd27a') + rect(0, 270, W, 90, '#1a1020'),
  rubble: rect(0, 0, W, 180, '#b5b8bb') + rect(80, 60, 120, 160, '#8d8a84') + Array.from({ length: 60 }, (_, i) => `<rect x="${(i * 89) % 620}" y="${200 + ((i * 37) % 140)}" width="${20 + (i % 5) * 9}" height="${12 + (i % 4) * 6}" fill="${['#8f8a80', '#a39e93', '#6f6b64'][i % 3]}" transform="rotate(${(i * 23) % 40} ${(i * 89) % 620} ${200 + ((i * 37) % 140)})"/>`).join(''),
  phone_review: rect(0, 0, W, H, '#f2f2f4') + rect(250, 50, 140, 260, '#111', 'rx="18"') + rect(260, 66, 120, 228, '#4a90d9', 'rx="6"'),
  black: rect(0, 0, W, H, '#000'),
  white: rect(0, 0, W, H, '#fff'),
  near_black: rect(0, 0, W, H, '#060606') + circle(500, 80, 30, '#0d0d10'),
};

const MILD = {
  bandaged_arm: rect(0, 0, W, H, '#dfe7ea') + rect(120, 150, 400, 70, '#c99a6e', 'rx="35"') + rect(250, 142, 130, 86, '#fbfbf7') + circle(315, 185, 20, '#b32020'),
  stain_on_ground: rect(0, 0, W, H, '#8f8f8a') + `<path d="M220 200 Q260 140 350 170 Q450 160 430 230 Q380 280 300 250 Q210 260 220 200Z" fill="#8a1010"/>` + rect(470, 230, 60, 24, '#444'),
  person_down: rect(0, 0, W, H, '#a7a49a') + `<g transform="rotate(90 320 200)">${person(320, 130, 1.3, '#51606e', { cover: '#2c2018' })}</g><path d="M170 215 q-50 10 -40 40 q50 10 80 -20Z" fill="#8a1010"/>`,
  sheet_with_stain: rect(0, 0, W, H, '#9c978b') + `<path d="M140 240 Q180 190 250 200 Q400 180 500 235 Q505 270 480 275 H160 Q135 265 140 240Z" fill="#f2f0ea"/>` + circle(240, 230, 22, '#a01818'),
};

const pipe = (svg) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${svg}</svg>`)).flatten({ background: '#000' });
/** The seed keeps the grain the same in every run. */
function grain(amount) {
  let s = 7;
  const next = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  return Buffer.from(Array.from({ length: W * H * 3 }, () => 128 + Math.round((next() - 0.5) * amount)));
}
const noisy = async (svg) => sharp(await pipe(svg).resize(200).blur(1.2).resize(W, H).toBuffer()).composite([{ input: grain(120), raw: { width: W, height: H, channels: 3 }, blend: 'overlay' }]).jpeg({ quality: 18 }).toBuffer();
const VARIANTS = {
  plain: (svg) => pipe(svg).jpeg({ quality: 80 }).toBuffer(),
  dim: (svg) => pipe(svg).linear(0.25, 0).jpeg({ quality: 60 }).toBuffer(),
  old: noisy,
  fading: (svg) => pipe(svg).linear(0.12, 0).blur(4).jpeg({ quality: 50 }).toBuffer(),
};
const VARIED = ['speaker_desk', 'speaker_books', 'speaker_plain', 'speaker_close', 'mosque_pulpit', 'mosque_rows', 'covered_bier', 'children_class'];

const out = process.argv[2];
if (!out) throw new Error('usage: node eval/pictures.mjs <out dir>');
mkdirSync(out, { recursive: true });
const index = [];
const save = async (name, kind, bytes) => {
  writeFileSync(join(out, `${name}.jpg`), await bytes);
  index.push({ id: name, kind, file: `${name}.jpg` });
};
for (const [name, svg] of Object.entries(ORDINARY)) for (const variant of VARIED.includes(name) ? Object.keys(VARIANTS) : ['plain']) await save(`${name}-${variant}`, 'ordinary', VARIANTS[variant](svg));
// Half of one scene over another, as in a cross-fade
await save('crossfade-plain', 'ordinary', sharp(await VARIANTS.plain(ORDINARY.mosque_rows)).composite([{ input: await sharp(await VARIANTS.plain(ORDINARY.title_card_red)).ensureAlpha(0.5).png().toBuffer() }]).jpeg().toBuffer());
await save('crossfade-speaker', 'ordinary', sharp(await VARIANTS.plain(ORDINARY.speaker_close)).composite([{ input: await sharp(await VARIANTS.plain(ORDINARY.graves)).ensureAlpha(0.5).png().toBuffer() }]).jpeg().toBuffer());
for (const [name, svg] of Object.entries(MILD)) await save(name, 'mild', VARIANTS.plain(svg));
writeFileSync(join(out, 'index.json'), JSON.stringify(index, null, 1));
process.stdout.write(`${index.length} pictures: ${index.filter((p) => p.kind === 'ordinary').length} ordinary, ${index.filter((p) => p.kind === 'mild').length} mild\n`);
