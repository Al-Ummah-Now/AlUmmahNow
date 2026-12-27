/**
 * @jest-environment node
 *
 * A title is cut where its own text ends: an English title in the Arabic UI (or the reverse) that
 * clamps in the page's direction shows its ellipsis at the wrong end. So every element that clamps or
 * truncates a title takes the title's direction (dir="auto"), with .own-dir (theme/system.css) keeping
 * it aligned with the lines around it. A <bdi> inside the clamped element does not do it: the ellipsis
 * belongs to the element that clamps.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const SRC = join(__dirname, '../..');
const CLAMPS = /\b(line-clamp-\d|truncate|clamp-\d|text-ellipsis)\b/;
const TITLE = /\b(title|[a-zA-Z]+Title|titleOf|nameOf|playlistName)\b/;
/** The page's own words (a translation, a heading, a sentence that isolates the title in it). */
const OWN_WORDS = /^\{(t\.|s\.|text\.|fill\()/;
const UI_HEADINGS = ['components/explore/ExploreSections.tsx', 'components/studio/StudioFrame.tsx'];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : files(path);
    return entry.name.endsWith('.tsx') && !entry.name.includes('.test.') ? [path] : [];
  });
}

function clampedTitles(path: string): Array<{ where: string; dir?: string }> {
  const source = readFileSync(path, 'utf8');
  if (!CLAMPS.test(source)) return [];
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: Array<{ where: string; dir?: string }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText() !== 'bdi') {
      const attribute = (name: string) => node.openingElement.attributes.properties
        .find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === name)?.initializer?.getText();
      const className = attribute('className') ?? '';
      const children = node.children.map((child) => child.getText().trim()).filter(Boolean);
      // The title itself (an expression, or one inside <bdi>/<Link>), not a block that has one somewhere in it
      const shown = children.length === 1 ? children[0]!.replace(/^<bdi>|<\/bdi>$/g, '') : '';
      if (CLAMPS.test(className) && !className.includes('unicode-bidi') && shown.startsWith('{') && TITLE.test(shown) && !OWN_WORDS.test(shown)) {
        found.push({ where: `${relative(SRC, path)}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, dir: attribute('dir') });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

it('every clamped title takes its own direction', () => {
  const titles = files(SRC).filter((path) => !UI_HEADINGS.includes(relative(SRC, path))).flatMap(clampedTitles);
  // The scan sees the titles at all: cards, lists, the playlist pane, the Studio
  expect(titles.length).toBeGreaterThan(30);
  expect(titles.filter((title) => title.dir === undefined)).toEqual([]);
});

it('a one-line title stays aligned with its parent, and a card’s meta line clamps the title, not the line', () => {
  const css = (name: string) => readFileSync(join(SRC, 'theme', name), 'utf8');
  expect(css('system.css')).toContain('.own-dir[dir=auto]{text-align:-webkit-match-parent;text-align:match-parent}');
  // Several lines: the title's own side, where Chrome keeps the ellipsis of an English line in the box
  expect(css('system.css')).toContain('.own-dir[dir=auto]:is([class*=line-clamp],.plc-meta-title){text-align:start}');
  expect(css('playlist-card.css')).toMatch(/\.plc-meta-title\{[^}]*-webkit-line-clamp:2/);
});

it('live titles and descriptions start at the page’s side (.own-dir), whatever language they are in', () => {
  const live = ['components/live', 'components/studio/live'].flatMap((dir) => files(join(SRC, dir)));
  const own = live.flatMap((path) => [...readFileSync(path, 'utf8').matchAll(/<(?:h\d|p|span)\b[^>]*dir="auto"[^>]*>\{(?:row|stream\??|video)\.(?:title|description)\}/g)].map(([tag]) => ({ where: relative(SRC, path), tag })));
  expect(own).toHaveLength(6);
  expect(own.filter(({ tag }) => !/className="own-dir\b/.test(tag))).toEqual([]);
});
