/**
 * A table's sideways scroll box must be positioned (`relative`). Screen-reader-only text in a table
 * (`sr-only`: a column header with no visible label, a caption) is `position: absolute`. In a scroll box
 * that is not positioned, its containing block is outside the box, so the box does not clip it: it sits at
 * its place in the table's far column and widens the whole page. On a phone the Errors page's "Index out
 * of sync" table (Rebuild column header) made the page 624px wide at 390px, and the browser zoomed the
 * page out.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..', 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx$/.test(p)) out.push(p);
  }
  return out;
}

/** Scroll boxes (a div with overflow-x-auto) around a table that holds absolutely positioned content but are not `relative`. */
export function unpositionedScrollBoxes(file: string, src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/<div className=\{?[`"]([^`"]*overflow-x-auto[^`"]*)[`"]/g)) {
    if (m[1].split(/\s+/).includes('relative')) continue;
    const after = src.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 6000);
    const end = after.indexOf('</table>');
    if (end < 0) continue;
    if (/sr-only|\babsolute\b/.test(after.slice(0, end))) out.push(`${file}:${src.slice(0, m.index).split('\n').length}`);
  }
  return out;
}

describe('table scroll boxes clip their screen-reader-only text', () => {
  it('every table scroll box holding sr-only or absolute content is relative', () => {
    const found = walk(SRC).flatMap((p) => unpositionedScrollBoxes(relative(SRC, p), readFileSync(p, 'utf8')));
    assert.deepEqual(found, [], 'add `relative` to these scroll boxes');
  });

  it('flags a scroll box that is not positioned, and passes a positioned one', () => {
    const bad = '<div className="overflow-x-auto"><table><thead><tr><th><span className="sr-only">Rebuild</span></th></tr></thead></table></div>';
    assert.equal(unpositionedScrollBoxes('x.tsx', bad).length, 1);
    assert.deepEqual(unpositionedScrollBoxes('x.tsx', bad.replace('"overflow-x-auto"', '"relative overflow-x-auto"')), []);
    assert.deepEqual(unpositionedScrollBoxes('x.tsx', '<div className="overflow-x-auto"><table><tr><td>a</td></tr></table></div>'), [], 'nothing positioned inside: fine either way');
  });
});
