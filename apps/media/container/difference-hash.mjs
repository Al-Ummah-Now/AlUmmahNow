// Horizontal comparison of adjacent pixels in one 9×8 grayscale image.
export function differenceHash(pixels) {
  if (pixels.length !== 72) return null;
  let result = 0n;
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      const index = row * 9 + column;
      result = (result << 1n) | (pixels[index] > pixels[index + 1] ? 1n : 0n);
    }
  }
  return result.toString(16).padStart(16, '0');
}
