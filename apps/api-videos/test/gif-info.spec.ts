/**
 * GIF posts keep the GIF's real size and play time (AlUmmahNow#2272): read from its bytes, not
 * made up (the upload used to answer 500×500 and 5 s for every GIF).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gifInfo } from '../src/lib/media/gif-info';

/** A one-frame 3×2 GIF89a, built by hand: header, screen, 2-colour table, one image, trailer. */
function stillGif(): Uint8Array {
  return new Uint8Array([
    ...Array.from('GIF89a', (c) => c.charCodeAt(0)),
    3, 0, 2, 0, 0x80, 0, 0, // 3×2, global colour table of 2
    0, 0, 0, 255, 255, 255,
    0x2c, 0, 0, 0, 0, 3, 0, 2, 0, 0, // image descriptor
    2, 2, 0x4c, 0x01, 0, // LZW min size 2, one sub-block, terminator
    0x3b,
  ]);
}

describe('gifInfo', () => {
  it('reads the size, frames and total delay of an animated GIF', () => {
    const bytes = new Uint8Array(readFileSync(join(__dirname, '../../web/e2e/test-fixtures/e2e-sample.gif')));
    assert.deepEqual(gifInfo(bytes), { width: 320, height: 180, frames: 8, duration: 1.6 });
  });

  it('a still GIF has its size and no duration', () => {
    assert.deepEqual(gifInfo(stillGif()), { width: 3, height: 2, frames: 1, duration: 0 });
  });

  it('a 0 delay plays at 1/10 s, as browsers do', () => {
    const one = stillGif();
    const gce = [0x21, 0xf9, 4, 0, 0, 0, 0, 0];
    const at = 6 + 7 + 6;
    const frame = Array.from(one.subarray(at, one.length - 1));
    const two = new Uint8Array([...one.subarray(0, at), ...gce, ...frame, ...gce, ...frame, 0x3b]);
    assert.deepEqual(gifInfo(two), { width: 3, height: 2, frames: 2, duration: 0.2 });
  });

  it('refuses what is not a well-formed GIF', () => {
    assert.equal(gifInfo(new TextEncoder().encode('not a gif at all')), null);
    assert.equal(gifInfo(stillGif().subarray(0, 24)), null);
    const zero = stillGif();
    zero[6] = 0;
    assert.equal(gifInfo(zero), null);
  });
});
