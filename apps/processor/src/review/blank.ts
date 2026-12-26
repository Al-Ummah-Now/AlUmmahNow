/**
 * Frames with nothing on them (black, faded, one flat colour): there is nothing to rate, and an answer about them is
 * noise. Only a picture that is the same everywhere counts, so a dark scene or a dim title is always looked at.
 *
 * In a JPEG of one colour every block after the first is coded the same way, so its data repeats to the end. That is
 * read from the bytes, without decoding the picture.
 */
const SOS = 0xda;
/** Each block of a flat picture takes 2 to 4 bits per part: a whole number of blocks fits every 12 bytes */
const REPEAT = 12;
/** The first blocks carry the colour, the last byte is filled up, and the end marker follows */
const HEAD = 12;
const TAIL = 4;

export function isBlankJpeg(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    const isScan = bytes[at + 1] === SOS;
    at += 2 + length;
    if (isScan) break;
  }
  const from = at + HEAD;
  const to = bytes.length - TAIL;
  if (to - from < REPEAT * 4) return false;
  for (let i = from + REPEAT; i < to; i++) if (bytes[i] !== bytes[i - REPEAT]) return false;
  return true;
}
