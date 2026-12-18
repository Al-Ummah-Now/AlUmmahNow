import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Distinct code points from the synced Uthmani 2:282 and 112:1. The inventory
// records Unicode coverage without retaining the licensed text in fixtures.
const verseCodePoints = {
  '2:282': '20 621 623 625 627 628 629 62a 62c 62d 62e 62f 630 631 633 634 635 636 637 639 63a 640 641 642 643 644 645 646 647 648 649 64a 64b 64c 64d 64e 64f 650 651 652 653 654 670 671 6d6 6d7 6da 6df 6e2 6e5 6e6',
  '112:1': '20 623 62d 62f 642 644 647 648 64c 64e 64f 651 652 671',
};

test('Amiri Quran has a nonzero glyph for every code point of synced verses 2:282 and 112:1', () => {
  const font = readFileSync(new URL('../../web/public/fonts/amiri-quran-regular.ttf', import.meta.url));
  const tables = Array.from({ length: font.readUInt16BE(4) }, (_, index) => 12 + index * 16);
  const entry = tables.find((offset) => font.toString('ascii', offset, offset + 4) === 'cmap');
  assert.notEqual(entry, undefined);
  const cmap = font.readUInt32BE(entry! + 8);
  const records = Array.from({ length: font.readUInt16BE(cmap + 2) }, (_, index) => cmap + 4 + index * 8);
  const unicode = records.map((record) => cmap + font.readUInt32BE(record + 4)).find((offset) => font.readUInt16BE(offset) === 4);
  assert.notEqual(unicode, undefined);
  const base = unicode!;
  const count = font.readUInt16BE(base + 6) / 2;
  const ends = base + 14;
  const starts = ends + count * 2 + 2;
  const deltas = starts + count * 2;
  const offsets = deltas + count * 2;
  for (const [reference, points] of Object.entries(verseCodePoints)) {
    for (const hex of points.split(' ')) {
      const point = parseInt(hex, 16);
      let glyph = 0;
      for (let index = 0; index < count; index++) {
        const start = font.readUInt16BE(starts + index * 2);
        const end = font.readUInt16BE(ends + index * 2);
        if (point < start || point > end) continue;
        const offsetField = offsets + index * 2;
        const offset = font.readUInt16BE(offsetField);
        const delta = font.readInt16BE(deltas + index * 2);
        if (!offset) glyph = (point + delta) & 0xffff;
        else {
          const mapped = font.readUInt16BE(offsetField + offset + (point - start) * 2);
          glyph = mapped ? (mapped + delta) & 0xffff : 0;
        }
        break;
      }
      assert.notEqual(glyph, 0, `${reference} has no glyph for U+${hex.toUpperCase()}`);
    }
  }
});
