/**
 * A picture in the server's page can fail before React is there, and nobody says so again: `<img ref={…}>` asks
 * once mounted. decode() tells a failed picture from an SVG without a size, whose naturalWidth is 0 too.
 */
export function whenFailedEarly(img: HTMLImageElement | null, failed: () => void): void {
  // currentSrc is empty while a lazy image has not started: nothing to judge yet
  if (!img?.complete || !img.currentSrc || img.naturalWidth > 0) return;
  img.decode().catch(() => {
    if (img.isConnected && img.complete && img.naturalWidth === 0) failed();
  });
}
