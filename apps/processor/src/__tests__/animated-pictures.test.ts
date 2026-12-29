/** Which files are pictures that move (review/animated.ts), from their first bytes. */
import { isAnimated } from '../review/animated';

const text = (value: string) => [...new TextEncoder().encode(value)];
const webp = (flags: number) => new Uint8Array([...text('RIFF'), 0, 0, 0, 0, ...text('WEBPVP8X'), 10, 0, 0, 0, flags, 0, 0, 0]);
const chunk = (type: string, length = 0) => [0, 0, 0, length, ...text(type), ...Array<number>(length + 4).fill(0)];
const png = (...chunks: number[][]) => new Uint8Array([0x89, ...text('PNG'), 13, 10, 26, 10, ...chunks.flat()]);

it.each([
  ['a GIF', new Uint8Array(text('GIF89a')), true],
  ['an older GIF', new Uint8Array(text('GIF87a')), true],
  ['a WebP with the animation bit', webp(0x02), true],
  ['a WebP that stands still', webp(0x10), false],
  ['a PNG with an animation chunk', png(chunk('IHDR', 13), chunk('acTL', 8), chunk('IDAT')), true],
  ['a PNG that stands still', png(chunk('IHDR', 13), chunk('IDAT'), chunk('acTL', 8)), false],
  ['a cut PNG', png([0, 0, 0]), false],
  ['a JPEG', new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), false],
  ['no bytes', new Uint8Array(), false],
])('%s', (_name, bytes, moves) => {
  expect(isAnimated(bytes)).toBe(moves);
});
