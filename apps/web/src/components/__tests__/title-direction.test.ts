/**
 * @jest-environment node
 *
 * A title is cut where its own text ends: an English title in the Arabic UI (or the reverse) that
 * clamps in the page's direction shows its ellipsis at the wrong end. So every element that clamps or
 * truncates a title takes the title's direction (dir="auto"), with .own-dir (theme/system.css) keeping
 * it aligned with the lines around it. A <bdi> inside the clamped element does not do it: the ellipsis
 * belongs to the element that clamps.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import ts from 'typescript';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- one rule for both apps, outside both projects
const { ownSideTitles } = require('../../../../../scripts/ui/own-side.cjs') as {
  ownSideTitles: (options: { src: string; css: string[]; ownSide?: Record<string, string> }) => { ok: string[]; wrong: string[] };
};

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
  // Several lines: the title's own side, where Chrome keeps the ellipsis of an English line in the box, in a box as wide
  // as the text, so the title and the line under it start together
  expect(css('system.css')).toMatch(/\.own-dir\[dir=auto\]:is\(\[class\*=line-clamp\],[^{]*\)\{text-align:start;inline-size:fit-content;max-inline-size:100%;text-wrap:wrap\}/);
  // …and only a title that is really cut does: the others start exactly at the page's side
  expect(css('system.css')).toMatch(/@supports \(animation-timeline:scroll\(self\)\)\{\.own-dir\[dir=auto\]:is\([^{]*\{[^}]*text-align:match-parent;inline-size:auto;animation:own-dir-cut linear both;animation-timeline:scroll\(self\)\}\}/);
  expect(css('system.css')).toContain('@keyframes own-dir-cut{from,to{text-align:start;inline-size:fit-content}}');
  expect(css('playlist-card.css')).toMatch(/\.plc-meta-title\{[^}]*-webkit-line-clamp:2/);
});

it('a title, name or description on a line of its own starts at the page’s side, whatever language it is in', () => {
  const css = readdirSync(join(SRC, 'theme')).filter((name) => name.endsWith('.css')).map((name) => join(SRC, 'theme', name));
  const { ok, wrong } = ownSideTitles({
    src: SRC,
    css: [...css, join(SRC, '../../../packages/fanous-tokens/nav/aun-nav.css')],
    ownSide: {
      'components/ChannelTile/': 'the name is centred in its tile, over a centred line',
      'components/studio/StudioFrame.tsx': 'the channel name and its handle are both put at the page’s side by hand (#2510)',
      'components/Community/types/': 'a post is read from its own side, with all that is in it (system.css, :where(article) [dir=auto])',
    },
  });
  // Add the own-dir class to these: dir="auto" alone moves them to the other side
  expect(wrong).toEqual([]);
  expect(ok.length).toBeGreaterThan(60);
});

it('the rule sees a title without .own-dir, and leaves the page’s sentences and form fields alone', () => {
  const src = mkdtempSync(join(tmpdir(), 'own-side-'));
  const css = join(src, 'x.css');
  writeFileSync(css, '.video-card h3,.hx-title,.new-title{-webkit-line-clamp:2}.own-dir[dir=auto]:is([class*=line-clamp],.hx-title,.video-card h3){inline-size:fit-content}');
  const scan = (jsx: string) => {
    writeFileSync(join(src, 'x.tsx'), `export const X = () => <section>${jsx}</section>;`);
    const { ok, wrong } = ownSideTitles({ src, css: [css] });
    return [ok.length, wrong.length];
  };
  try {
    expect(scan('<h1 dir="auto">{video.title}</h1>')).toEqual([0, 1]);
    expect(scan('<h1 dir={known ? "ltr" : \'auto\'} className="text-xl">{channelName}</h1>')).toEqual([0, 1]);
    expect(scan('<div className="flex gap-2"><Link dir="auto" href="/x">{ch.name}</Link></div>')).toEqual([0, 1]);
    expect(scan('<h1 className="own-dir text-xl" dir="auto">{video.title}</h1>')).toEqual([1, 0]);
    // Several lines cut with an ellipsis: .own-dir too, so its box hugs the text, however the clamp is written
    expect(scan('<p className="line-clamp-2" dir="auto">{video.title}</p>')).toEqual([0, 1]);
    expect(scan('<p className="own-dir line-clamp-2" dir="auto">{video.title}</p>')).toEqual([1, 0]);
    expect(scan('<p className="own-dir line-clamp-2 text-balance" dir="auto">{video.title}</p>')).toEqual([0, 1]);
    expect(scan('<div className="video-card"><h3 className="truncate" dir="auto">{video.title}</h3></div>')).toEqual([0, 1]);
    expect(scan('<div className="video-card"><h3 className="own-dir truncate" dir="auto">{video.title}</h3></div>')).toEqual([1, 0]);
    expect(scan('<b className="own-dir hx-title" dir="auto">{video.title}</b>')).toEqual([1, 0]);
    // A new class that clamps and is not in the .own-dir rule yet
    expect(scan('<b className="own-dir new-title" dir="auto">{video.title}</b>')).toEqual([0, 1]);
    // A name inside a line has no side
    expect(scan('<div className="other-card"><h3 className="truncate" dir="auto">{video.title}</h3></div>')).toEqual([0, 1]);
    expect(scan('<p>{by} <span dir="auto">{channelName}</span></p>')).toEqual([0, 0]);
    expect(scan('<p dir="auto">{t("by", { name })}</p>')).toEqual([0, 0]);
    expect(scan('<div className="flex"><input dir="auto" value={title} /></div>')).toEqual([0, 0]);
  } finally {
    rmSync(src, { recursive: true });
  }
});
