/**
 * The card and tooltip coverage scan (owner rule 2026-12-09: "all cards should have ! in a circle
 * showing tooltip and linking to admin help, all tags, icons, colors, progress bars, charts should have
 * tooltips"). Reads the JSX of the covered folders and reports:
 *  - a card (a panel or tile class) that is not a <HelpCard help="…">;
 *  - a tag, colour swatch, bar, meter or icon that is not a <Tip …> and not inside one;
 *  - a chart without `help`, a chip without `help`;
 *  - a browser title tooltip (a `title=` on an HTML element, an SVG <title>).
 * Anything that is none of these on purpose says why with data-help-exempt="<reason>". List rows
 * (<li>), table cells, labels, forms and links are not cards. COVERED grows with each PR of the stack
 * until it is the whole of src.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const SRC = join(__dirname, '..', '..', 'src');

/** Folders and files (relative to src) whose every card and sign must have help. */
export const COVERED = [
  'app/(protected)/costs',
  'app/(protected)/operations',
  'components/charts',
  'components/capacity',
  'components/agents/AgentUsageTable.tsx',
  'components/agents/AgentPullsTable.tsx',
  'components/agents/AgentBlocksView.tsx',
  'components/content/jobs.tsx',
  'components/content/job-status-chip.tsx',
  'components/content/caption-jobs.tsx',
  'components/help',
];

export interface Finding {
  file: string;
  line: number;
  rule: 'card' | 'sign' | 'icon' | 'chart' | 'chip' | 'title' | 'exempt';
  message: string;
}

/** Elements that are rows, cells, controls or links: never cards (the card around them has the "!"). */
const NOT_CARDS = new Set(['li', 'label', 'form', 'details', 'summary', 'tr', 'td', 'th', 'button', 'a', 'Link', 'input', 'select', 'textarea', 'dd', 'dt', 'RelatedSettings']);

function walk(p: string, out: string[] = []): string[] {
  if (statSync(p).isDirectory()) {
    for (const name of readdirSync(p)) walk(join(p, name), out);
  } else if (/\.tsx$/.test(p) && !/\.test\.tsx$/.test(p)) out.push(p);
  return out;
}

export function coveredFiles(): string[] {
  return COVERED.flatMap((c) => walk(join(SRC, c)));
}

/** The text of the JSX opening tag starting at `start` (at `<`), honouring braces and quotes. */
export function openingTag(src: string, start: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start + 1; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (depth > 0 && (c === '"' || c === "'" || c === '`')) quote = c;
    else if (depth === 0 && (c === '"' || c === "'")) quote = c;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === '>' && depth === 0) return src.slice(start, i + 1);
  }
  return src.slice(start);
}

/** An attribute's literal value, '{expr}' for an expression, null when absent. */
export function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)'|\\{\\s*['"\`]([^'"\`]*)['"\`]\\s*\\})`));
  if (m) return m[1] ?? m[2] ?? m[3] ?? '';
  return new RegExp(`\\s${name}=\\{`).test(tag) ? '{expr}' : null;
}

/** Everything in the tag's className, literal parts and expressions alike. */
function classText(tag: string): string {
  const m = tag.match(/\sclassName=(?:"([^"]*)"|\{([\s\S]*?)\}(?=\s+[a-zA-Z-]+=|\s*\/?>))/);
  return m ? (m[1] ?? m[2] ?? '') : '';
}

const has = (cls: string, token: string) => new RegExp(`(^|[\\s\`'"{])${token.replace(/[[\]().-]/g, '\\$&')}(?=$|[\\s\`'"}])`).test(cls);

export function isCardClass(cls: string): boolean {
  if (['cost-panel', 'cost-tile', 'aun-card-pad', 'aun-glass-panel', 'ep-card'].some((c) => has(cls, c))) return true;
  if (/\bcardClass\b|\bSETTING_SECTION_CLASS\b/.test(cls)) return true;
  const surface = has(cls, 'bg-surface') || has(cls, 'bg-surface-2');
  const bordered = has(cls, 'border');
  const rounded = /(^|\s)rounded(-lg|-xl|-md|-\[var\(--aun-radius-card\)\])?(?=\s|$)/.test(cls);
  const padded = /(^|\s)p-[3-8](?=\s|$)/.test(cls);
  return surface && bordered && rounded && padded;
}

/** A tag, a colour swatch, a bar or a meter. */
export function signKind(tagName: string, cls: string, tag: string): string | null {
  if (tagName === 'progress' || tagName === 'meter') return 'bar';
  const role = attr(tag, 'role');
  if (role === 'meter' || role === 'progressbar') return 'bar';
  if (has(cls, 'cost-bar-track')) return 'bar';
  if (has(cls, 'cost-pill')) return 'tag';
  if (has(cls, 'cost-dot')) return 'colour';
  if (has(cls, 'rounded-full') && has(cls, 'text-xs') && /(^|\s)px-[1-3](\.5)?(?=\s|$)/.test(cls)) return 'tag';
  if (/\sstyle=\{\{\s*background:/.test(tag) && has(cls, 'inline-block')) return 'colour';
  if (role === 'img') return 'chart';
  return null;
}

const CHARTS = ['StackedBarChart', 'TimeSeriesChart', 'TrendChart'];
const CHIPS = ['Chip', 'StatusChip', 'ContactStatusChip'];

/** Where <Tip>…</Tip> and <ChartTips>…</ChartTips> enclose the source: a sign or icon inside one has its tooltip. */
export function tipRanges(src: string): [number, number][] {
  const out: [number, number][] = [];
  for (const name of ['Tip', 'ChartTips']) {
    const stack: number[] = [];
    const re = new RegExp(`<(/?)${name}(?=[\\s/>])`, 'g');
    for (let m = re.exec(src); m; m = re.exec(src)) {
      if (m[1]) {
        const start = stack.pop();
        if (start !== undefined) out.push([start, m.index]);
        continue;
      }
      if (/\/>$/.test(openingTag(src, m.index))) continue;
      stack.push(m.index);
    }
  }
  return out;
}

export function scanSource(file: string, src: string): Finding[] {
  const out: Finding[] = [];
  const lineOf = (i: number) => src.slice(0, i).split('\n').length;
  const ranges = tipRanges(src);
  const inTipRange = (i: number) => ranges.some(([a, b]) => i > a && i < b);
  const re = /<([A-Za-z][A-Za-z0-9.]*)(?=[\s/>])/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const name = m[1]!;
    // A type argument (useState<Mode>) or a comparison is not JSX
    const before = src.slice(Math.max(0, m.index - 1), m.index);
    if (/[A-Za-z0-9_$)\]]/.test(before)) continue;
    const tag = openingTag(src, m.index);
    const line = lineOf(m.index);
    const exempt = attr(tag, 'data-help-exempt');
    if (exempt !== null) {
      if (!exempt.trim()) out.push({ file, line, rule: 'exempt', message: `<${name}> data-help-exempt needs a reason` });
      continue;
    }
    if (name === 'HelpCard' || name === 'Tip' || name === 'ChartTips') continue;
    if (CHARTS.includes(name)) {
      if (attr(tag, 'help') === null) out.push({ file, line, rule: 'chart', message: `<${name}> has no help: pass help="<area>.<name>" so its marks' tooltips link to the guide` });
      continue;
    }
    if (CHIPS.includes(name)) {
      if (attr(tag, 'help') === null) out.push({ file, line, rule: 'chip', message: `<${name}> has no help: pass help="<area>.<name>" for its tooltip` });
      continue;
    }
    if (name === 'svg') {
      // A chart's plot: role="group", its marks carry data-tip and the file renders them in <ChartTips>
      const plot = attr(tag, 'role') === 'group' && /<ChartTips\b/.test(src);
      if (!plot && !inTipRange(m.index)) out.push({ file, line, rule: 'icon', message: '<svg> icon has no tooltip: wrap it in <Tip help="…">, or say why it needs none with data-help-exempt="<reason>" (for example, inside a labelled button)' });
      continue;
    }
    if (name === 'title') {
      out.push({ file, line, rule: 'title', message: '<title> is a browser tooltip: give the mark data-tip and render it in <ChartTips>' });
      continue;
    }
    if (/^[a-z]/.test(name) && name !== 'iframe' && attr(tag, 'title') !== null) {
      out.push({ file, line, rule: 'title', message: `title= on <${name}> is a browser-only tooltip: use <Tip>` });
    }
    const cls = classText(tag);
    if (!cls) continue;
    if (!NOT_CARDS.has(name) && isCardClass(cls)) {
      out.push({ file, line, rule: 'card', message: `<${name}> is a card without a "!": make it <HelpCard as="${/^[a-z]/.test(name) ? name : 'div'}" help="<area>.<name>">, or say why it is not a card with data-help-exempt="<reason>"` });
      continue;
    }
    const sign = signKind(name, cls, tag);
    if (sign && !inTipRange(m.index)) out.push({ file, line, rule: 'sign', message: `<${name}> is a ${sign} without a tooltip: make it <Tip as="${/^[a-z]/.test(name) ? name : 'span'}" help="<area>.<name>">, or say why with data-help-exempt="<reason>"` });
  }
  return out;
}

export function scanCovered(): Finding[] {
  return coveredFiles().flatMap((f) => scanSource(relative(join(SRC, '..'), f), readFileSync(f, 'utf8')));
}
