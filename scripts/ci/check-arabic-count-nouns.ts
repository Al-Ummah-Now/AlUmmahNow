/**
 * Arabic counted nouns agree with their number (owner 2026-12-20: «أطول من ١٠٠ حرفًا» is wrong,
 * it is «أطول من ١٠٠ حرف»). Arabic picks the noun's form from the count: one and two are words
 * of their own («حرف واحد», «حرفان»/«حرفين»), 3–10 take the plural («أحرف»), 11–99 the
 * accusative singular («حرفًا»), 100+ the genitive singular («حرف»). A message that writes
 * `{max} حرفًا` is right for some values and wrong for the rest, so this fails on:
 *
 *   - a placeholder (`{max}`, `${n}`, `{{count}}`) directly before a counted noun, outside a plural
 *     select. Write `{max, plural, one {…} two {…} few {# أحرف} many {# حرفًا} other {# حرف}}`
 *     (fillTemplate), or pass the count through formatCountNoun (packages/shared-types count-nouns.ts)
 *     when code builds the text;
 *   - «من» between the count and a plural noun («{count} من المرئيات», «٣ من الملفات»), which
 *     dodges the agreement instead of writing it. A share of a whole is right («{percent} من
 *     المشاهدات», «{done} من {total}»);
 *   - a plural select whose forms put `#` before a counted noun but lack `one`, `two`, `few` or
 *     `many`, or put the wrong form in one («# يوم» under `few`);
 *   - a written number before the wrong form («١٠٠ حرفًا», «٧ يومًا», «٢ يوم»);
 *   - a `few:`/`many:`/`other:` key of a plural object (i18n-library style) with the wrong form,
 *     and a `one:`/`two:` key that writes the number before the noun («{count} يوم»).
 *
 * A line that is not a count (a name before «قناة», a language before «ترجمة») goes in
 * scripts/ci/arabic-count-nouns-allowlist.txt as `path<TAB>text from the line  # reason`.
 *
 * Usage: node --experimental-strip-types scripts/ci/check-arabic-count-nouns.ts
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOTS = ['apps', 'packages'];

const SKIP_DIR = new Set(['node_modules', '.next', 'dist', '.open-next', '.wrangler', '.astro', '__tests__', 'test', 'tests', 'e2e', '__mocks__', 'migrations', 'coverage', 'build']);
const SOURCE = /\.(ts|tsx|js|jsx|mjs|astro|md|mdx|json)$/;
const TEST_FILE = /\.(test|spec)\.[a-z]+$/;

/** [plural (3–10), accusative singular (11–99), genitive singular (100+)], without diacritics. */
type Forms = [few: string[], many: string[], other: string[]];

/** Counted nouns, keyed by meaning. Add a noun here when a message counts something new. */
export const NOUNS: Record<string, Forms> = {
  day: [['أيام'], ['يوما'], ['يوم']],
  hour: [['ساعات'], ['ساعة'], ['ساعة']],
  minute: [['دقائق'], ['دقيقة'], ['دقيقة']],
  second: [['ثوان', 'ثواني'], ['ثانية'], ['ثانية']],
  week: [['أسابيع'], ['أسبوعا'], ['أسبوع']],
  month: [['أشهر', 'شهور'], ['شهرا'], ['شهر']],
  year: [['سنوات', 'أعوام'], ['سنة', 'عاما'], ['سنة', 'عام']],
  character: [['أحرف', 'حروف'], ['حرفا'], ['حرف']],
  word: [['كلمات'], ['كلمة'], ['كلمة']],
  video: [['مرئيات'], ['مرئيا'], ['مرئي']],
  comment: [['تعليقات'], ['تعليقا'], ['تعليق']],
  post: [['منشورات'], ['منشورا'], ['منشور']],
  time: [['مرات'], ['مرة'], ['مرة']],
  subscriber: [['مشتركين'], ['مشتركا'], ['مشترك']],
  view: [['مشاهدات'], ['مشاهدة'], ['مشاهدة']],
  viewer: [['مشاهدين'], ['مشاهدا'], ['مشاهد']],
  user: [['مستخدمين'], ['مستخدما'], ['مستخدم']],
  message: [['رسائل'], ['رسالة'], ['رسالة']],
  reply: [['ردود'], ['ردا'], ['رد']],
  like: [['إعجابات'], ['إعجابا'], ['إعجاب']],
  notification: [['إشعارات'], ['إشعارا'], ['إشعار']],
  item: [['عناصر'], ['عنصرا'], ['عنصر']],
  suggestion: [['اقتراحات'], ['اقتراحا'], ['اقتراح']],
  neuron: [['عصبونات', 'نيورونات'], ['عصبونا', 'نيورونا'], ['عصبون', 'نيورون']],
  person: [['أشخاص'], ['شخصا'], ['شخص']],
  channel: [['قنوات'], ['قناة'], ['قناة']],
  page: [['صفحات'], ['صفحة'], ['صفحة']],
  image: [['صور'], ['صورة'], ['صورة']],
  file: [['ملفات'], ['ملفا'], ['ملف']],
  clip: [['مقاطع'], ['مقطعا'], ['مقطع']],
  section: [['أقسام'], ['قسما'], ['قسم']],
  request: [['طلبات'], ['طلبا'], ['طلب']],
  change: [['تغييرات', 'تغيرات'], ['تغييرا', 'تغيرا'], ['تغيير', 'تغير']],
  part: [['أجزاء'], ['جزءا'], ['جزء']],
  moderator: [['مشرفين'], ['مشرفا'], ['مشرف']],
  link: [['روابط'], ['رابطا'], ['رابط']],
  task: [['مهام', 'مهمات'], ['مهمة'], ['مهمة']],
  option: [['خيارات'], ['خيارا'], ['خيار']],
  level: [['مستويات'], ['مستوى'], ['مستوى']],
  invite: [['دعوات'], ['دعوة'], ['دعوة']],
  card: [['بطاقات'], ['بطاقة'], ['بطاقة']],
  attempt: [['محاولات'], ['محاولة'], ['محاولة']],
  track: [['مسارات'], ['مسارا'], ['مسار']],
  language: [['لغات'], ['لغة'], ['لغة']],
  episode: [['حلقات'], ['حلقة'], ['حلقة']],
  line: [['أسطر'], ['سطرا'], ['سطر']],
  operation: [['عمليات'], ['عملية'], ['عملية']],
  report: [['بلاغات'], ['بلاغا'], ['بلاغ']],
  translation: [['ترجمات'], ['ترجمة'], ['ترجمة']],
  transformation: [['تحويلات'], ['تحويلا'], ['تحويل']],
  member: [['أعضاء'], ['عضوا'], ['عضو']],
  event: [['أحداث'], ['حدثا'], ['حدث']],
  batch: [['دفعات'], ['دفعة'], ['دفعة']],
  playlist: [['قوائم'], ['قائمة'], ['قائمة']],
  email: [['رسائل'], ['رسالة'], ['رسالة']],
  short: [['مقاطع'], ['مقطعا'], ['مقطع']],
  result: [['نتائج'], ['نتيجة'], ['نتيجة']],
  check: [['فحوص', 'فحوصات'], ['فحصا'], ['فحص']],
  reason: [['أسباب'], ['سببا'], ['سبب']],
  setting: [['إعدادات'], ['إعدادا'], ['إعداد']],
  field: [['حقول'], ['حقلا'], ['حقل']],
  color: [['ألوان'], ['لونا'], ['لون']],
  approver: [['موافقين'], ['موافقا'], ['موافق']],
  stream: [['بثوث'], ['بثا'], ['بث']],
  key: [['مفاتيح'], ['مفتاحا'], ['مفتاح']],
  alert: [['تنبيهات'], ['تنبيها'], ['تنبيه']],
  resource: [['موارد'], ['موردا'], ['مورد']],
  dollar: [['دولارات'], ['دولارا'], ['دولار']],
  entry: [['مداخل', 'مدخلات'], ['مدخلا'], ['مدخل']],
  chapter: [['فصول'], ['فصلا'], ['فصل']],
  voice: [['أصوات'], ['صوتا'], ['صوت']],
  record: [['سجلات'], ['سجلا'], ['سجل']],
  article: [['مقالات'], ['مقالة'], ['مقالة']],
  guide: [['أدلة'], ['دليلا'], ['دليل']],
  problem: [['مشكلات', 'مشاكل'], ['مشكلة'], ['مشكلة']],
  feature: [['ميزات'], ['ميزة'], ['ميزة']],
  signal: [['إشارات'], ['إشارة'], ['إشارة']],
  step: [['خطوات'], ['خطوة'], ['خطوة']],
  action: [['إجراءات'], ['إجراء'], ['إجراء']],
  trial: [['تجارب'], ['تجربة'], ['تجربة']],
  jump: [['قفزات'], ['قفزة'], ['قفزة']],
  group: [['مجموعات'], ['مجموعة'], ['مجموعة']],
  state: [['حالات'], ['حالة'], ['حالة']],
  category: [['فئات'], ['فئة'], ['فئة']],
  error: [['أخطاء'], ['خطأ'], ['خطأ']],
  session: [['جلسات'], ['جلسة'], ['جلسة']],
  device: [['أجهزة'], ['جهازا'], ['جهاز']],
  account: [['حسابات'], ['حسابا'], ['حساب']],
  question: [['أسئلة'], ['سؤالا'], ['سؤال']],
  point: [['نقاط'], ['نقطة'], ['نقطة']],
  owner: [['ملاك'], ['مالكا'], ['مالك']],
  subscription: [['اشتراكات'], ['اشتراكا'], ['اشتراك']],
  share: [['مشاركات'], ['مشاركة'], ['مشاركة']],
  scholar: [['علماء'], ['عالما'], ['عالم']],
  site: [['مواقع'], ['موقعا'], ['موقع']],
  frame: [['إطارات'], ['إطارا'], ['إطار']],
  title: [['عناوين'], ['عنوانا'], ['عنوان']],
  description: [['أوصاف'], ['وصفا'], ['وصف']],
  domain: [['نطاقات'], ['نطاقا'], ['نطاق']],
  upload: [['رفعات'], ['رفعة'], ['رفعة']],
  creator: [['صناع'], ['صانع'], ['صانع']],
  value: [['قيم'], ['قيمة'], ['قيمة']],
  captionLine: [['أسطر', 'سطور'], ['سطرا'], ['سطر']],
  webhook: [['هوكس'], ['هوك'], ['هوك']],
  word2: [['ألفاظ'], ['لفظا'], ['لفظ']],
};

type Category = 'few' | 'many' | 'other';
const FORM_INDEX: Record<Category, 0 | 1 | 2> = { few: 0, many: 1, other: 2 };

/** Every counted form → the categories it is right for, per noun. */
const FORM_LOOKUP = new Map<string, Array<{ noun: string; categories: Set<Category> }>>();
for (const [noun, forms] of Object.entries(NOUNS)) {
  (['few', 'many', 'other'] as Category[]).forEach((category) => {
    for (const form of forms[FORM_INDEX[category]]) {
      const list = FORM_LOOKUP.get(form) ?? [];
      let entry = list.find((e) => e.noun === noun);
      if (!entry) {
        entry = { noun, categories: new Set() };
        list.push(entry);
      }
      entry.categories.add(category);
      FORM_LOOKUP.set(form, list);
    }
  });
}

/** Without short vowels, tanween, shadda, sukun, dagger alif or tatweel. */
export function bare(word: string): string {
  return word.replace(/[\u064B-\u065F\u0670\u0640]/g, '');
}

/** The categories a counted form is right for, or undefined when the word is not counted. */
export function categoriesOf(word: string): Set<Category> | undefined {
  const entries = FORM_LOOKUP.get(bare(word));
  if (!entries) return undefined;
  const all = new Set<Category>();
  for (const e of entries) for (const c of e.categories) all.add(c);
  return all;
}

/** Every plural a count can take («مرئيات», «ملفات»), without diacritics. */
const PLURALS = new Set(Object.values(NOUNS).flatMap(([few]) => few));

/** Whether a word is a counted noun's plural, with or without «الـ» («المرئيات», «دقائق»). */
export function isCountedPlural(word: string): boolean {
  const w = bare(word);
  return PLURALS.has(w) || (w.startsWith('ال') && PLURALS.has(w.slice(2)));
}

/** CLDR Arabic plural category of a whole number. */
export function arabicCategory(n: number): 'zero' | 'one' | 'two' | 'few' | 'many' | 'other' {
  if (n === 0) return 'zero';
  if (n === 1) return 'one';
  if (n === 2) return 'two';
  const r = n % 100;
  if (r >= 3 && r <= 10) return 'few';
  if (r >= 11 && r <= 99) return 'many';
  return 'other';
}

const ARABIC = /[\u0621-\u064A]/;
const WORD = '([\\u0621-\\u065F\\u0670\\u0640]+)';
/** Spaces and direction marks, typed or as escapes in the source (`{count}\\u00a0من المرئيات`). */
const GAP = '(?:[\\s\\u00a0\\u200e\\u200f\\u061c]|\\\\u(?:00a0|200e|200f|061c))*';
const PLACEHOLDER = new RegExp(`(\\$\\{[^}]+\\}|\\{\\{\\s*\\w+\\s*\\}\\}|\\{\\w+\\})${GAP}${WORD}`, 'g');
const LITERAL = new RegExp(`(?<![\\dA-Za-z٠-٩.,٫٬])(?:\\{#(\\d+)\\}|([0-9٠-٩]+))(?![\\d٠-٩٫٬]|[.,]\\d)${GAP}${WORD}`, 'g');
/** A count, «من», then a word: `{count} من المرئيات`, `# من الملفات`, `{formatNumber(n)} من المرئيات`, «٣ من المرئيات». */
const PARTITIVE = new RegExp(`(\\$?\\{+[^{}]*\\}+|#|(?<![\\dA-Za-z٠-٩])[0-9٠-٩]+)${GAP}من${GAP}${WORD}(?:${GAP}${WORD})?`, 'g');
/** Placeholders that hold a share: «{percent} من المشاهدات» is a part of all the views. */
const SHARES = new Set(['percent', 'pct', 'share']);
const PLURAL_HEAD = /\{(\w+),\s*plural,/g;
const OBJECT_KEY = /(?:^|[{,\s])["']?(zero|one|two|few|many|other)["']?\s*:\s*["'`]/g;

/** Placeholders that hold a name, never a number («أزال {actor} تعليقًا»: {actor} removed a comment). */
export const NOT_COUNTS = new Set(['actor', 'target', 'member', 'channelName', 'channel', 'name', 'file', 'pipeline', 'role', 'who', 'lang', 'network', 'title', 'user', 'caption', 'action', 'brand', 'brandNb', 'aBrand', 'ABrand', 'bBrand', 'lBrand', 'brandSite', 'brandShortSite', 'brandChannelSites']);

/** The plural-object key a string at `at` belongs to (`few: '{count} أيام'`), if any. */
function objectKeyAt(line: string, at: number): string | undefined {
  OBJECT_KEY.lastIndex = 0;
  let key: string | undefined;
  for (let m = OBJECT_KEY.exec(line); m && m.index < at; m = OBJECT_KEY.exec(line)) key = m[1];
  return key;
}

function toNumber(digits: string): number {
  return Number(digits.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)));
}

/** Plural selects in a line: their span and their forms. */
function pluralBlocks(line: string): Array<{ start: number; end: number; forms: Record<string, string> }> {
  const blocks: Array<{ start: number; end: number; forms: Record<string, string> }> = [];
  PLURAL_HEAD.lastIndex = 0;
  for (let m = PLURAL_HEAD.exec(line); m; m = PLURAL_HEAD.exec(line)) {
    let j = m.index + m[0].length;
    let depth = 1;
    while (j < line.length && depth > 0) {
      if (line[j] === '{') depth += 1;
      else if (line[j] === '}') depth -= 1;
      j += 1;
    }
    const body = line.slice(m.index + m[0].length, j - 1);
    const forms: Record<string, string> = {};
    const key = /\s*(=?\w+)\s*\{/g;
    let k = 0;
    while (k < body.length) {
      key.lastIndex = k;
      const km = key.exec(body);
      if (!km || km.index !== k) break;
      let e = km.index + km[0].length;
      let d = 1;
      while (e < body.length && d > 0) {
        if (body[e] === '{') d += 1;
        else if (body[e] === '}') d -= 1;
        e += 1;
      }
      forms[km[1]] = body.slice(km.index + km[0].length, e - 1);
      k = e;
      while (k < body.length && /\s/.test(body[k])) k += 1;
    }
    blocks.push({ start: m.index, end: j, forms });
    PLURAL_HEAD.lastIndex = j;
  }
  return blocks;
}

export interface Finding {
  file: string;
  line: number;
  problem: string;
  text: string;
}

/** Findings in one file's text (path relative to the repo root). */
export function scanText(file: string, text: string): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (!ARABIC.test(line)) return;
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
    const add = (problem: string) => findings.push({ file, line: i + 1, problem, text: trimmed.slice(0, 200) });

    const blocks = pluralBlocks(line);
    for (const block of blocks) {
      const counted = Object.entries(block.forms).filter(([, form]) => new RegExp(`#${GAP}${WORD}`).test(form) && categoriesOf(new RegExp(`#${GAP}${WORD}`).exec(form)![1]));
      if (!counted.length) continue;
      for (const needed of ['one', 'two', 'few', 'many']) {
        if (!(needed in block.forms) && !(needed === 'one' && '=1' in block.forms) && !(needed === 'two' && '=2' in block.forms)) add(`plural select has no \`${needed}\` form, so the count reads with the wrong noun`);
      }
      for (const [key, form] of counted) {
        const word = new RegExp(`#${GAP}${WORD}`).exec(form)![1];
        if (key === 'one' || key === 'two' || key === '=1' || key === '=2') add(`\`${key}\` writes the number before «${word}»: write the word («يوم واحد», «يومان»)`);
        else if (key === 'few' || key === 'many' || key === 'other') {
          if (!categoriesOf(word)!.has(key)) add(`\`${key}\` uses «${word}», the form for another count`);
        }
      }
    }
    const outside = blocks.reduceRight((s, b) => s.slice(0, b.start) + ' '.repeat(b.end - b.start) + s.slice(b.end), line);

    // `#` counts inside a select, everything else outside one
    for (const m of [...line.matchAll(PARTITIVE)].filter((x) => x[1] === '#').concat([...outside.matchAll(PARTITIVE)].filter((x) => x[1] !== '#'))) {
      // «الويب هوكس»: the counted word is the second one
      const plural = [m[2], m[3]].find((w, k) => w && isCountedPlural(w) && (k === 0 || bare(m[2]) === 'الويب'));
      if (!plural) continue;
      const name = /(\w+)\W*$/.exec(m[1])?.[1];
      if (name && (NOT_COUNTS.has(name) || SHARES.has(name))) continue;
      add(`${m[1]} then «من ${plural}»: write the noun in the count's own form (a plural select or formatCountNoun), not «من» and a plural`);
    }

    PLACEHOLDER.lastIndex = 0;
    for (let m = PLACEHOLDER.exec(outside); m; m = PLACEHOLDER.exec(outside)) {
      const categories = categoriesOf(m[2]);
      if (!categories) continue;
      const name = /^\{+\s*(\w+)\s*\}+$/.exec(m[1])?.[1];
      if (name && NOT_COUNTS.has(name)) continue;
      const objectKey = objectKeyAt(outside, m.index);
      if (objectKey === 'few' || objectKey === 'many' || objectKey === 'other') {
        if (!categories.has(objectKey)) add(`\`${objectKey}:\` uses «${m[2]}», the form for another count`);
        continue;
      }
      if (objectKey === 'zero') continue;
      if (objectKey === 'one' || objectKey === 'two') {
        add(`\`${objectKey}:\` writes the number before «${m[2]}»: write the word`);
        continue;
      }
      add(`${m[1]} before «${m[2]}»: the noun's form depends on the number; use a plural select or formatCountNoun`);
    }
    LITERAL.lastIndex = 0;
    for (let m = LITERAL.exec(outside); m; m = LITERAL.exec(outside)) {
      const categories = categoriesOf(m[3]);
      if (!categories) continue;
      const n = toNumber(m[1] ?? m[2]);
      const category = arabicCategory(n);
      if (category === 'one' || category === 'two') add(`${m[1] ?? m[2]} before «${m[3]}»: one and two are words («يوم واحد», «يومان»)`);
      else if (category !== 'zero' && !categories.has(category)) add(`${m[1] ?? m[2]} before «${m[3]}»: wrong form for this number`);
    }
  });
  return findings;
}

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (SKIP_DIR.has(name)) continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, out);
    else if (SOURCE.test(name) && !TEST_FILE.test(name) && !name.endsWith('.d.ts') && name !== 'package.json' && !name.endsWith('tsconfig.json')) out.push(path);
  }
}

/** `path<TAB>text  # reason` lines: a finding whose line contains the text is allowed. */
export function parseAllowlist(text: string): Array<{ file: string; snippet: string }> {
  const out: Array<{ file: string; snippet: string }> = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const [file, rest = ''] = raw.split('\t');
    const snippet = rest.replace(/\s+#\s.*$/, '').trim();
    if (file && snippet) out.push({ file: file.trim(), snippet });
  }
  return out;
}

export function scanRepo(root: string): Finding[] {
  const files: string[] = [];
  for (const r of ROOTS) walk(join(root, r), files);
  return files.sort().flatMap((path) => scanText(relative(root, path), readFileSync(path, 'utf8')));
}

function main(): void {
  const root = process.cwd();
  const allowPath = join(root, 'scripts/ci/arabic-count-nouns-allowlist.txt');
  let allow: Array<{ file: string; snippet: string }> = [];
  try {
    allow = parseAllowlist(readFileSync(allowPath, 'utf8'));
  } catch {
    // no allowlist: every finding fails
  }
  const findings = scanRepo(root);
  const used = new Set<number>();
  const failing = findings.filter((f) => {
    const at = allow.findIndex((a) => a.file === f.file && f.text.includes(a.snippet));
    if (at >= 0) used.add(at);
    return at < 0;
  });
  const stale = allow.filter((_, i) => !used.has(i));
  if (failing.length || stale.length) {
    for (const f of failing) console.error(`${f.file}:${f.line} ${f.problem}\n    ${f.text}`);
    for (const s of stale) console.error(`allowlist entry matches nothing any more, remove it: ${s.file}\t${s.snippet}`);
    console.error(`\n${failing.length} Arabic count/noun problem(s). Arabic: one and two are words, 3–10 plural, 11–99 accusative singular, 100+ genitive singular.`);
    process.exit(1);
  }
  console.log(`arabic-count-nouns: ok (${findings.length} allowed line(s)).`);
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1])) main();
