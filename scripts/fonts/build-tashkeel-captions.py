#!/usr/bin/env python3
"""
Builds "Tashkeel Captions", the caption font with automatic vowel marks (wiki AUN-CAPTIONS,
"Vowel marks on Arabic captions"), from Tashkeel Kitab by iEasyBooks
(https://github.com/ieasybooks/tashkeel-kitab).

    uv run --python 3.12 --with 'fonttools[woff]==4.69.1' --with uharfbuzz==0.57.0 \
        scripts/fonts/build-tashkeel-captions.py <TashkeelKitab.ttf> <out dir>

It writes TashkeelCaptions.ttf (Android, Windows, Linux) and TashkeelCaptions.woff2 (website, Apple)
and prints their SHA-256. The input is checked against the pinned hash.

What changes, and why:
- The marks at the end of a word are left out (the upstream `ss01` feature) by default: its lookup
  joins `calt`, which every text engine applies, in the same stage and order. No player has to turn
  a font feature on, and some cannot.
- COLR/CPAL go: upstream draws its marks in blue; captions use the caption's own colour.
- 2048 units per em become 1800: Kitab's letters are smaller than the captions' usual Arabic faces.
- The line is tall enough for stacked marks (shadda, vowel and dagger alif), so none is cut off.
- The glyphs are renumbered so those the rules name sit together. Recent HarfBuzz (Chrome, Firefox)
  walks a rule's class table once per rule when a font is first used: with 302,656 rules over
  scattered glyphs that held the page for a third of a second; over neighbours it takes under half of that.
- The TTF gives its space a second code, U+205F. Android shapes text one word at a time and cuts at the
  ordinary space, so the rules would not see the words around («إن شاء» became «إنّ شاء»). It does not
  cut at this one and still breaks a line there; its app draws with it.
- A new name, as the license asks of changed versions with reserved names ("Scheherazade", "SIL";
  neither is used here) and so nobody takes this for the original. The copyright and the SIL Open
  Font License 1.1 notices stay in the file; OFL.txt ships next to it.
"""
import hashlib
import sys
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.ttLib.reorderGlyphs import reorderGlyphs

SOURCE_SHA256 = "fcaffa6131604704b3828f4beb553121625a54864387d8df40cc942cdb040c5c"
SOURCE = "https://github.com/ieasybooks/tashkeel-kitab/blob/ece00d3f8ca48e84d9b3be7f224bd1870c348450/dist/TashkeelKitab.ttf"
FAMILY = "Tashkeel Captions"
POSTSCRIPT = "TashkeelCaptions-Regular"
VERSION = "Version 2.200; captions 1"
UNITS_PER_EM = 1800
# The top mark of «الله» is at 2952; players clip or box a line at the ascent
ASCENT, DESCENT = 2960, 1080
JOINING_SPACE = 0x205F


def words_without_endings(gsub) -> None:
    records = gsub.FeatureList.FeatureRecord
    endings = next(r for r in records if r.FeatureTag == "ss01").Feature.LookupListIndex
    arabic = next(s for s in gsub.ScriptList.ScriptRecord if s.ScriptTag == "arab").Script
    systems = [arabic.DefaultLangSys] + [r.LangSys for r in arabic.LangSysRecord]
    for system in systems:
        found = [records[i] for i in system.FeatureIndex if records[i].FeatureTag == "calt"]
        assert len(found) == 1, "every Arabic language system has one calt"
        feature = found[0].Feature
        feature.LookupListIndex = sorted({*feature.LookupListIndex, *endings})
        feature.LookupCount = len(feature.LookupListIndex)


def group_glyphs(font) -> None:
    """Glyphs named by the same class tables become neighbours; the tables then span few glyphs."""
    used = {glyph: [] for glyph in font.getGlyphOrder()}
    table = 0
    for lookup in font["GSUB"].table.LookupList.Lookup:
        for subtable in lookup.SubTable:
            subtable = getattr(subtable, "ExtSubTable", subtable)
            for part in ("BacktrackClassDef", "InputClassDef", "LookAheadClassDef"):
                classes = getattr(subtable, part, None)
                if not classes:
                    continue
                for glyph in classes.classDefs:
                    used[glyph].append(table)
                table += 1
    first, *rest = font.getGlyphOrder()
    # By how many tables name them, then by which: the busiest together, at the end
    rest.sort(key=lambda glyph: (len(used[glyph]), used[glyph]))
    reorderGlyphs(font, [first, *rest])


def rename(name) -> None:
    for record in list(name.names):
        if record.platformID != 3:
            name.names.remove(record)
    values = {
        1: FAMILY, 2: "Regular", 3: f"{VERSION};{POSTSCRIPT}", 4: FAMILY, 5: VERSION, 6: POSTSCRIPT,
        10: "Tashkeel Kitab 2.2 by iEasyBooks, changed for captions: no marks at word ends, one colour, "
            "larger letters and taller lines. " + SOURCE,
        16: FAMILY, 17: "Regular",
    }
    for id_, value in values.items():
        name.setName(value, id_, 3, 1, 0x409)


def main() -> None:
    source, out = Path(sys.argv[1]), Path(sys.argv[2])
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    if digest != SOURCE_SHA256:
        sys.exit(f"{source} is {digest}, not the pinned Tashkeel Kitab 2.2 ({SOURCE})")
    font = TTFont(source, recalcTimestamp=False)
    words_without_endings(font["GSUB"].table)
    for tag in ("COLR", "CPAL", "FFTM"):
        del font[tag]
    font["head"].unitsPerEm = UNITS_PER_EM
    font["hhea"].ascent, font["hhea"].descent, font["hhea"].lineGap = ASCENT, -DESCENT, 0
    os2 = font["OS/2"]
    os2.sTypoAscender, os2.sTypoDescender, os2.sTypoLineGap = ASCENT, -DESCENT, 0
    os2.usWinAscent, os2.usWinDescent = ASCENT, DESCENT
    rename(font["name"])
    font.ensureDecompiled()
    group_glyphs(font)

    out.mkdir(parents=True, exist_ok=True)
    ttf, woff2 = out / "TashkeelCaptions.ttf", out / "TashkeelCaptions.woff2"
    font.save(ttf)
    # From the saved bytes: the rules (10 MB) are compiled once
    packed = TTFont(ttf, recalcTimestamp=False)
    packed.flavor = "woff2"
    packed.save(woff2)
    whole = TTFont(ttf, recalcTimestamp=False)
    for table in whole["cmap"].tables:
        if table.isUnicode():
            table.cmap[JOINING_SPACE] = table.cmap[ord(" ")]
    whole.save(ttf)
    for file in (ttf, woff2):
        print(hashlib.sha256(file.read_bytes()).hexdigest(), file.stat().st_size, file.name)


if __name__ == "__main__":
    main()
