/**
 * Finds text that would start at the wrong side of the page.
 *
 * dir="auto" gives a title the direction of its own words, and moves its start side with it: an Arabic title on
 * the English page then sits at the right, away from the lines around it. `.own-dir` keeps the reading direction
 * and the page's side. A new title, name or description with dir="auto" that is a line of its own needs it.
 *
 * Read from the source, so a new one is found wherever it is. Used by the tests of apps/web and apps/admin-web.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

/** What people type into keeps its own side; <bdi> is always part of a line. */
const NOT_A_LINE = /^(input|textarea|select|option|bdi|Input|Textarea|Autocomplete|Choose)$/;
const BLOCK_TAG = /^(h[1-6]|p|div|li|dt|dd|td|th|figcaption|summary|blockquote)$/;
const BLOCK_CLASS = /(^|[\s"'`])(block|flex|grid|truncate|basis-full|w-full)(?=[\s"'`]|$)/;
const FLEX_PARENT = /(^|[\s"'`])(inline-)?(flex|grid)(?=[\s"'`]|$)/;
/** `title`, `video.title`, `channelName`, `titleFor(…)`, `item.label`: a person's own words for a thing */
const NAMES_SOMETHING = /^(title|name|description|label|about|bio|who|channel|city|secondary|labels|\w*(Title|Name|Description|Label|Labels|Line)(En|Ar|Localized)?|(title|name)(En|Ar|Of|For|_\w+)|\w+_(title|name|description))$/;
/** Its side is set already: by a class or a style of its own, or by .aun-start-text around it (system.css) */
const SIDE_SET = /\bown-dir\b|\bplace-items-center\b|text-left \[html\[dir=rtl\]_&\]:text-right|text-align:match-parent|\btext-center\b/;
/** Several lines cut with an ellipsis start at their own side: Chrome puts the ellipsis outside the box otherwise */
const CLAMP = /\bline-clamp-\d/;

export interface OwnSideOptions {
  /** The app's src folder */
  src: string;
  /** Files (or folders) whose text keeps its own side on purpose, each with the reason */
  ownSide?: Record<string, string>;
  /** Stylesheets that say which classes cut a text to one line (a box) or to several (its own side) */
  css: string[];
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : files(path);
    return entry.name.endsWith('.tsx') && !entry.name.includes('.test.') ? [path] : [];
  });
}

/** Classes whose rules have `property`: the last class of each selector, so `.card .card-title` is card-title */
function classesWith(css: string, property: RegExp): Set<string> {
  const found = new Set<string>();
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!property.test(body!)) continue;
    for (const selector of selectors!.split(',')) {
      const name = /\.([\w-]+)[^\s.]*$/.exec(selector.trim())?.[1];
      if (name) found.add(name);
    }
  }
  return found;
}

/** The same for a rule on a plain tag inside a class: `.video-card h3` is ['video-card', 'h3'] */
function tagsInClasses(css: string, property: RegExp): [string, string][] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, , body]) => property.test(body!)).flatMap(([, selectors]) => selectors!.split(',').flatMap((selector) => {
    const [, name, tag] = /\.([\w-]+)[^\s.]*[\s>]+([a-z]\w*)(?:[:[][^\s]*)?$/.exec(selector.trim()) ?? [];
    return name && tag ? [[name, tag] as [string, string]] : [];
  }));
}

type Opening = ts.JsxOpeningElement | ts.JsxSelfClosingElement;
const attribute = (node: Opening, name: string) => node.attributes.properties
  .find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === name)?.initializer?.getText() ?? '';

const PAGE_WORDS = /^(t|fill|format|translateDynamic)$/;

/**
 * The names used in what an element shows. Not the ones that only decide (a condition), nor those inside the page's
 * own sentence (`t('by', { name })`), nor an attribute's: except `value`, which a cell shows.
 */
function shownNames(node: ts.Node, found: string[] = []): string[] {
  if (ts.isIdentifier(node)) found.push(node.text);
  else if (ts.isJsxSelfClosingElement(node)) {
    for (const a of node.attributes.properties) if (ts.isJsxAttribute(a) && a.name.getText() === 'value' && a.initializer) shownNames(a.initializer, found);
  } else if (ts.isJsxElement(node) || ts.isJsxFragment(node)) node.children.forEach((child) => shownNames(child, found));
  else if (ts.isConditionalExpression(node)) [node.whenTrue, node.whenFalse].forEach((part) => shownNames(part, found));
  else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) shownNames(node.right, found);
  else if (!(ts.isCallExpression(node) && PAGE_WORDS.test(node.expression.getText()))) ts.forEachChild(node, (child) => { shownNames(child, found); });
  return found;
}

export function ownSideTitles({ src, css, ownSide = {} }: OwnSideOptions): { ok: string[]; wrong: string[] } {
  const styles = css.map((path) => readFileSync(path, 'utf8')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const oneLine = classesWith(styles, /text-overflow:\s*ellipsis/);
  const SEVERAL = /-webkit-line-clamp:\s*[2-9]|unicode-bidi:\s*plaintext/;
  const manyLines = classesWith(styles, SEVERAL);
  const manyLineTags = tagsInClasses(styles, SEVERAL);
  const has = (names: Set<string>, className: string) => (className.match(/[\w-]+/g) ?? []).some((name) => names.has(name));
  const ok: string[] = [];
  const wrong: string[] = [];
  for (const path of files(src)) {
    if (Object.keys(ownSide).some((start) => relative(src, path).startsWith(start))) continue;
    const source = readFileSync(path, 'utf8');
    if (!/\bdir=("auto"|\{[^}]*'auto')/.test(source)) continue;
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node, parents: string[]) => {
      if (ts.isJsxElement(node)) {
        const opening = node.openingElement;
        const tag = opening.tagName.getText();
        const className = attribute(opening, 'className');
        const isBox = BLOCK_TAG.test(tag) || BLOCK_CLASS.test(className) || has(oneLine, className) || FLEX_PARENT.test(parents.at(-1) ?? '');
        const shown = node.children.flatMap((child) => shownNames(child));
        if (/^("auto"|\{.*'auto')/.test(attribute(opening, 'dir')) && !NOT_A_LINE.test(tag) && isBox && shown.some((name) => NAMES_SOMETHING.test(name))) {
          const clamped = CLAMP.test(className) || has(manyLines, className) || manyLineTags.some(([name, inner]) => inner === tag && parents.some((p) => has(new Set([name]), p)));
          const fine = SIDE_SET.test(className) || /textAlign: start\b/.test(attribute(opening, 'style')) || clamped || parents.some((p) => /\baun-start-text\b/.test(p));
          (fine ? ok : wrong).push(`${relative(src, path)}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} <${tag}> ${[...new Set(shown)].join(' ')}`);
        }
        parents = [...parents, className];
      }
      ts.forEachChild(node, (child) => visit(child, parents));
    };
    visit(file, []);
  }
  return { ok, wrong };
}
