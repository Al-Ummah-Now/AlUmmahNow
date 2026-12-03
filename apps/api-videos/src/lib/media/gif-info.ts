/**
 * A GIF's size and play time, read from its own bytes (GIF89a spec): the logical screen
 * width/height, and the sum of the frames' delays (Graphic Control Extensions, in 1/100 s).
 * Walks the block structure rather than searching for byte patterns, so image data can't be
 * mistaken for a delay. Null when the bytes aren't a well-formed GIF.
 */
export interface GifInfo {
  width: number;
  height: number;
  /** Seconds, two decimals; 0 for a still GIF */
  duration: number;
  frames: number;
}

/** Browsers play a 0 or 1 hundredths delay at 1/10 s; so do we, for the duration. */
const MIN_DELAY = 10;

export function gifInfo(bytes: Uint8Array): GifInfo | null {
  const ascii = String.fromCharCode(...bytes.subarray(0, 6));
  if (ascii !== 'GIF87a' && ascii !== 'GIF89a') return null;
  if (bytes.length < 13) return null;
  const u16 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8);
  const width = u16(6);
  const height = u16(8);
  if (!width || !height) return null;
  let at = 13;
  const packed = bytes[10]!;
  if (packed & 0x80) at += 3 * (1 << ((packed & 0x07) + 1));

  /** Skips a run of sub-blocks; the index after its 0 terminator, or -1 past the end. */
  const skipSubBlocks = (from: number): number => {
    let i = from;
    while (i < bytes.length) {
      const size = bytes[i]!;
      if (size === 0) return i + 1;
      i += size + 1;
    }
    return -1;
  };

  let hundredths = 0;
  let frames = 0;
  let pendingDelay: number | null = null;
  while (at < bytes.length) {
    const introducer = bytes[at]!;
    if (introducer === 0x3b) break; // trailer
    if (introducer === 0x21) {
      const label = bytes[at + 1];
      if (label === 0xf9 && bytes[at + 2] === 4) pendingDelay = u16(at + 4);
      at = skipSubBlocks(at + 2);
    } else if (introducer === 0x2c) {
      if (at + 10 > bytes.length) return null;
      const local = bytes[at + 9]!;
      at += 10;
      if (local & 0x80) at += 3 * (1 << ((local & 0x07) + 1));
      at = skipSubBlocks(at + 1); // LZW minimum code size, then the image data
      frames += 1;
      hundredths += Math.max(pendingDelay ?? 0, MIN_DELAY);
      pendingDelay = null;
    } else {
      return null;
    }
    if (at < 0) return null;
  }
  if (frames === 0) return null;
  return { width, height, duration: frames > 1 ? Math.round(hundredths) / 100 : 0, frames };
}
