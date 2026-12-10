/**
 * The card and tooltip coverage scan (owner rule 2026-12-09: "all cards should have ! in a circle
 * showing tooltip and linking to admin help, all tags, icons, colors, progress bars, charts should have
 * tooltips"). Reads the JSX of the covered folders and reports:
 *  - a card (a panel or tile class) that is not a <HelpCard help="…">;
 *  - a tag, colour swatch, bar, meter or icon that is not a <Tip …> and not inside one;
 *  - a chart without `help`, a chip without `help`;
 *  - a browser title tooltip (a `title=` on an HTML element, an SVG <title>);
 *  - a tooltip inside a link, button, summary or label (a control inside a control): put it beside
 *    the control, or give the control its own tooltip (useControlTip, TipLink).
 * Anything that is none of these on purpose says why with data-help-exempt="<reason>"; a control
 * whose label holds signs that cannot carry a tooltip (a tooltip cannot sit inside a button) says so
 * once with data-help-exempt-within="<reason>", which covers every sign and icon inside it. List rows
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
  'components/help',
  'components/ui.tsx',
  'app/(protected)/moderation',
  'app/(protected)/errors',
  'app/(protected)/review-alerts',
  'app/(protected)/comments',
  'app/(protected)/community',
  'app/(protected)/contact',
  'app/(protected)/approvals',
  'app/(protected)/audit',
  'app/(protected)/auth-requests',
  'app/(protected)/category-suggestions',
  'components/auth-requests',
  'components/CategorySuggestionsReview.tsx',
  'app/(protected)/videos',
  'app/(protected)/channels',
  'app/(protected)/playlists',
  'app/(protected)/imports',
  'app/(protected)/deleted',
  'app/(protected)/recently-deleted',
  'app/(protected)/legacy-profiles',
  'components/content',
  'components/audit/AuditCard.tsx',
  'components/imports',
  'components/trash',
  'app/(protected)/media',
  'app/(protected)/captions-settings',
  'app/(protected)/categories',
  'app/(protected)/live-streaming',
  'app/(protected)/translations',
  'components/captions',
  'components/live',
  'components/localized',
  'components/settings/RelatedSettings.tsx',
  'components/media',
  'app/(protected)/users',
  'app/(protected)/creators',
  'app/(protected)/tiers',
  'app/(protected)/tier-requests',
  'app/(protected)/settings',
  'app/(protected)/platform-settings',
  'app/(protected)/app-config',
  'app/(protected)/features',
  'app/(protected)/age-rules',
  'app/(protected)/payments',
  'app/(protected)/site-theme',
  'app/(protected)/profile-emails',
  'app/(protected)/notifications',
  'components/creators',
  'components/app-config',
  'components/features',
  'components/shell/AdminNotifications.tsx',
  'components/users',
  'components/payments',
  'components/age-rules',
  'components/agents',
  'components/invites',
  'components/tier-requests',
];

export interface Finding {
  file: string;
  line: number;
  rule: 'card' | 'sign' | 'icon' | 'chart' | 'chip' | 'title' | 'exempt' | 'dl' | 'nested';
  message: string;
}

/** Elements that are rows, cells, controls or links: never cards (the card around them has the "!"). */
const NOT_CARDS = new Set(['li', 'label', 'details', 'summary', 'tr', 'td', 'th', 'button', 'a', 'Link', 'input', 'select', 'textarea', 'dd', 'dt', 'RelatedSettings']);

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
    // A comment between props (a line of its own, // … or /* … */): an apostrophe in it opens no string
    if (c === '/' && src[i + 1] === '/' && /^\s*$/.test(src.slice(src.lastIndexOf('\n', i) + 1, i))) {
      i = src.indexOf('\n', i);
      if (i < 0) break;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i = src.indexOf('*/', i + 2) + 1;
      if (i < 1) break;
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

/**
 * An attribute's literal value, '{expr}' for an expression, null when absent. Found by plain string
 * search: no pattern is built from the name.
 */
export function attr(tag: string, name: string): string | null {
  const key = `${name}=`;
  for (let i = tag.indexOf(key); i >= 0; i = tag.indexOf(key, i + 1)) {
    if (!/\s/.test(tag[i - 1] ?? '')) continue;
    const rest = tag.slice(i + key.length);
    const quote = rest[0];
    if (quote === '"' || quote === "'") {
      const end = rest.indexOf(quote, 1);
      return end < 0 ? '' : rest.slice(1, end);
    }
    if (quote === '{') {
      const literal = rest.match(/^\{\s*(['"`])([^'"`]*)\1\s*\}/);
      return literal ? literal[2]! : '{expr}';
    }
  }
  return null;
}

/** Whether a boolean attribute is set: written bare (`<HelpCard dl …>`) or with a value. */
export function flag(tag: string, name: string): boolean {
  return attr(tag, name) !== null || tag.split(/[\s/>]+/).includes(name);
}

/** Everything in the tag's className, literal parts and expressions alike. */
function classText(tag: string): string {
  const m = tag.match(/\sclassName=(?:"([^"]*)"|\{([\s\S]*?)\}(?=\s+[a-zA-Z-]+=|\s*\/?>))/);
  return m ? (m[1] ?? m[2] ?? '') : '';
}

/** Whether the className text has this class: its words, split at spaces, quotes and braces (no pattern built from the class). */
const has = (cls: string, token: string) => cls.split(/[\s`'"{}]+/).includes(token);

export function isCardClass(cls: string): boolean {
  if (['cost-panel', 'cost-tile', 'aun-card-pad', 'aun-glass-panel', 'ep-card'].some((c) => has(cls, c))) return true;
  if (/\bcardClass\b/.test(cls)) return true;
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
  // A bar's fill: coloured, its width the value
  if (/\sstyle=\{\{\s*width:/.test(tag) && /(^|[\s`'"{])bg-[\w-]+/.test(cls)) return 'bar';
  if (has(cls, 'cost-pill')) return 'tag';
  // A status chip coloured from a lookup (WORKFLOW_STATUS_CHIP[status], chipClasses[tone])
  if (/\b([A-Z_]*CHIP[A-Z_]*|[a-zA-Z]*[cC]hipClass(es)?)\[/.test(cls)) return 'tag';
  if (has(cls, 'cost-dot')) return 'colour';
  if (has(cls, 'rounded-full') && has(cls, 'text-xs') && /(^|\s)px-[1-3](\.5)?(?=\s|$)/.test(cls)) return 'tag';
  // A square-cornered tag: small text, little padding, its own fill or border
  if (has(cls, 'rounded') && /(^|[\s`'"{])text-(xs|sm)(?=$|[\s`'"}])/.test(cls) && /(^|[\s`'"{])px-[12](\.5)?(?=$|[\s`'"}])/.test(cls) && /(^|[\s`'"{])(bg-(danger|chip|surface-2|warn|success|accent)[\w-]*|border)(?=$|[\s`'"}])/.test(cls)) return 'tag';
  if (/\sstyle=\{\{\s*background:/.test(tag) && has(cls, 'inline-block')) return 'colour';
  if (role === 'img') return 'chart';
  return null;
}

/** Controls: never tags or signs. */
const CONTROLS = new Set(['button', 'a', 'Link', 'input', 'select', 'textarea', 'label', 'option']);

const CHARTS = ['StackedBarChart', 'TimeSeriesChart', 'TrendChart', 'DailyChart', 'ProviderLineChart'];
/** Card components: they render the HelpCard themselves when given its help id. */
const CARD_COMPONENTS = ['SectionCard'];
const CHIPS = ['Chip', 'StatusChip', 'ContactStatusChip', 'AuthRequestStatusChip', 'DeliveryChip'];

/** Where <Tip>…</Tip> and <ChartTips>…</ChartTips> enclose the source: a sign or icon inside one has its tooltip. */
export function tipRanges(src: string): [number, number][] {
  const out: [number, number][] = [];
  for (const name of ['Tip', 'ChartTips']) {
    const stack: number[] = [];
    for (const m of tagsNamed(src, name)) {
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

/** Every opening and closing tag (`<Name`, `</Name`) of this name: one fixed pattern, filtered by name. */
export function tagsNamed(src: string, name: string): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  const re = /<(\/?)([A-Za-z][A-Za-z0-9.]*)(?=[\s/>])/g;
  for (let m = re.exec(src); m; m = re.exec(src)) if (m[2] === name) out.push(m);
  return out;
}

/** The names of the elements written directly inside the element whose opening tag starts at `start`. */
function childTags(src: string, start: number, nested = false): string[] {
  const open = openingTag(src, start);
  if (/\/>$/.test(open)) return [];
  const out: string[] = [];
  const re = /<(\/?)([A-Za-z][A-Za-z0-9.]*)(?=[\s/>])/g;
  re.lastIndex = start + open.length;
  let depth = 0;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (/[A-Za-z0-9_$)\]]/.test(src[m.index - 1] ?? '')) continue;
    if (m[1]) {
      if (depth === 0) break;
      depth--;
      continue;
    }
    if (nested || depth === 0) out.push(m[2]!);
    if (!/\/>$/.test(openingTag(src, m.index))) depth++;
  }
  return out;
}

export function directChildren(src: string, start: number): string[] {
  return childTags(src, start);
}

function isBorderedPanel(cls: string, src: string, start: number): boolean {
  if (!has(cls, 'border')) return false;
  const tags = childTags(src, start, true);
  return tags.some((tag) => /^h[1-6]$/.test(tag)) && tags.some((tag) => ['dl', 'table', 'button', 'Button'].includes(tag));
}

/** Controls a tooltip may not sit in, and the components that render a tooltip (focusable trigger). */
const NEST_CONTROLS = ['a', 'Link', 'TipLink', 'button', 'summary', 'label'];
function tooltipInside(name: string, tag: string): boolean {
  if (name === 'Tip' || name === 'HelpCard' || name === 'ChartTips') return true;
  if (CHIPS.includes(name)) return attr(tag, 'help') !== null;
  // These two drop their tooltip when told they are inside a control
  if (name === 'MonoId' || name === 'LocalTime') return !/\sinControl(?=[\s/>=])/.test(tag);
  return false;
}

/** Where each element named `name` encloses the source (its opening tag to its closing tag). */
function elementRanges(src: string, name: string): [number, number][] {
  const out: [number, number][] = [];
  const stack: number[] = [];
  for (const m of tagsNamed(src, name)) {
    if (m[1]) {
      const start = stack.pop();
      if (start !== undefined) out.push([start, m.index]);
      continue;
    }
    if (/\/>$/.test(openingTag(src, m.index))) continue;
    stack.push(m.index);
  }
  return out;
}

/** Where an element with data-help-exempt-within encloses the source (opening tag to its closing tag). */
export function exemptWithinRanges(src: string): [number, number][] {
  const out: [number, number][] = [];
  const re = /<([a-z][a-z0-9]*)(?=[\s>])/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (attr(openingTag(src, m.index), 'data-help-exempt-within') === null) continue;
    let depth = 1;
    for (const t of tagsNamed(src, m[1]!)) {
      if (t.index <= m.index) continue;
      if (t[1]) depth -= 1;
      else if (!/\/>$/.test(openingTag(src, t.index))) depth += 1;
      if (depth === 0) {
        out.push([m.index, t.index]);
        break;
      }
    }
  }
  return out;
}

export function scanSource(file: string, src: string): Finding[] {
  const out: Finding[] = [];
  const lineOf = (i: number) => src.slice(0, i).split('\n').length;
  const ranges = [...tipRanges(src), ...exemptWithinRanges(src)];
  const controls = NEST_CONTROLS.flatMap((n) => elementRanges(src, n).map(([a, b]) => [a, b, n] as const));
  const inTipRange = (i: number) => ranges.some(([a, b]) => i > a && i < b);
  const re = /<([A-Za-z][A-Za-z0-9.]*)(?=[\s/>])/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const name = m[1]!;
    // A type argument (useState<Mode>) or a comparison is not JSX
    const before = src.slice(Math.max(0, m.index - 1), m.index);
    if (/[A-Za-z0-9_$)\]]/.test(before)) continue;
    const tag = openingTag(src, m.index);
    const line = lineOf(m.index);
    const within = attr(tag, 'data-help-exempt-within');
    if (within !== null && !within.trim()) out.push({ file, line, rule: 'exempt', message: `<${name}> data-help-exempt-within needs a reason` });
    const exempt = attr(tag, 'data-help-exempt');
    if (exempt !== null) {
      if (!exempt.trim()) out.push({ file, line, rule: 'exempt', message: `<${name}> data-help-exempt needs a reason` });
      continue;
    }
    if (name === 'HelpCard' && !flag(tag, 'dl') && directChildren(src, m.index).some((c) => c === 'dt' || c === 'dd')) {
      out.push({ file, line, rule: 'dl', message: '<HelpCard> holds a <dt> or <dd>: in a <dl> such a group may hold only <dt> and <dd>, so give it dl (its "!" then goes in a <dd> of its own)' });
    }
    if (tooltipInside(name, tag)) {
      const control = controls.find(([a, b]) => m!.index > a && m!.index < b);
      if (control) out.push({ file, line, rule: 'nested', message: `<${name}> renders a tooltip inside <${control[2]}>: a control cannot sit in a control. Put it beside the ${control[2]}, give the ${control[2]} its own tooltip (useControlTip, TipLink), or pass inControl` });
    }
    if (name === 'HelpCard' || name === 'Tip' || name === 'ChartTips') continue;
    // A component that takes the help id renders the HelpCard or Tip itself (ContactMessageArticle)
    if (/^[A-Z]/.test(name) && attr(tag, 'help') !== null && !CHARTS.includes(name)) continue;
    if (CHARTS.includes(name)) {
      if (attr(tag, 'help') === null) out.push({ file, line, rule: 'chart', message: `<${name}> has no help: pass help="<area>.<name>" so its marks' tooltips link to the guide` });
      continue;
    }
    if (CARD_COMPONENTS.includes(name)) {
      if (attr(tag, 'help') === null) out.push({ file, line, rule: 'card', message: `<${name}> has no help: pass help="<area>.<name>" for its "!"` });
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
    if (!NOT_CARDS.has(name) && (isCardClass(cls) || (name !== 'dialog' && isBorderedPanel(cls, src, m.index)))) {
      out.push({ file, line, rule: 'card', message: `<${name}> is a card without a "!": make it <HelpCard as="${/^[a-z]/.test(name) ? name : 'div'}" help="<area>.<name>">, or say why it is not a card with data-help-exempt="<reason>"` });
      continue;
    }
    // Buttons, links and fields are controls: their label says what they do
    if (CONTROLS.has(name)) continue;
    const sign = signKind(name, cls, tag);
    if (sign && !inTipRange(m.index)) out.push({ file, line, rule: 'sign', message: `<${name}> is a ${sign} without a tooltip: make it <Tip as="${/^[a-z]/.test(name) ? name : 'span'}" help="<area>.<name>">, or say why with data-help-exempt="<reason>"` });
  }
  return out;
}

export function scanCovered(): Finding[] {
  return coveredFiles().flatMap((f) => scanSource(relative(join(SRC, '..'), f), readFileSync(f, 'utf8')));
}
