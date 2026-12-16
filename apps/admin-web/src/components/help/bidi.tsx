/**
 * Latin runs inside Arabic help text (owner review 2026-12-16, Mobile apps tips): "SHA-256" broke at its hyphen
 * across lines, and consecutive console names ("Test and release ← App integrity ← App signing") were laid out
 * left to right, so an Arabic reader met the steps in the wrong order.
 *
 * In Arabic text each run of Latin words (with the digits, dots, hyphens, slashes and "&" inside it) becomes its
 * own left-to-right isolate (<bdi dir="ltr">, so the arrows and punctuation around it follow the Arabic order)
 * that never wraps inside itself (white-space: nowrap). A run longer than LATIN_NOWRAP_MAX characters is still
 * isolated but may wrap, so it can never push a narrow popover or a phone page sideways. Text with no Arabic
 * letter (English) is returned as it is.
 *
 * Used by every help renderer: the "?" and "!" popovers and the built-in guide (RichText), and the wiki guide
 * articles (HelpContent).
 */
import type { ReactNode } from 'react';

/** The longest Latin run kept on one line; longer runs are isolated but may wrap. */
export const LATIN_NOWRAP_MAX = 40;

const ARABIC = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;
/** A Latin word, then more words joined by a space or " & ". Trailing dots, hyphens and slashes stay outside. */
const LATIN_RUN = /[A-Za-z0-9](?:[A-Za-z0-9._/+#@:-]*[A-Za-z0-9])?(?:(?: | & )[A-Za-z0-9](?:[A-Za-z0-9._/+#@:-]*[A-Za-z0-9])?)*/g;

export function hasArabic(text: string): boolean {
  return ARABIC.test(text);
}

export type BidiPart = { latin: boolean; text: string };

/** The text cut into Latin runs and the rest (framework-free, for tests). Without Arabic: one part. */
export function bidiParts(text: string, arabic = hasArabic(text)): BidiPart[] {
  if (!arabic) return [{ latin: false, text }];
  const parts: BidiPart[] = [];
  let at = 0;
  for (const m of text.matchAll(LATIN_RUN)) {
    const start = m.index ?? 0;
    if (start > at) parts.push({ latin: false, text: text.slice(at, start) });
    parts.push({ latin: true, text: m[0] });
    at = start + m[0].length;
  }
  if (at < text.length) parts.push({ latin: false, text: text.slice(at) });
  return parts;
}

/**
 * React nodes for a text: Latin runs in Arabic text isolated (see above). `arabic` overrides the detection, for a
 * fragment of a longer Arabic paragraph that has no Arabic letter of its own (a bold console name).
 */
export function isolateLatin(text: string, arabic?: boolean): ReactNode {
  const parts = bidiParts(text, arabic ?? hasArabic(text));
  if (parts.length === 1 && !parts[0]!.latin) return text;
  return parts.map((p, i) =>
    p.latin ? (
      <bdi key={i} dir="ltr" data-latin-run="" className={p.text.length <= LATIN_NOWRAP_MAX ? 'whitespace-nowrap' : undefined}>
        {p.text}
      </bdi>
    ) : (
      p.text
    ),
  );
}
