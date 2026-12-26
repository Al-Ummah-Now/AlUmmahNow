/** Plays from a place in the video. A position set before the length is known can be lost, so it waits for that. */
export function playFrom(el: HTMLMediaElement, ms: number): void {
  const go = () => {
    el.currentTime = ms / 1000;
  };
  if (el.readyState >= 1) go();
  else el.addEventListener('loadedmetadata', go, { once: true });
  // Asked at once, inside the click: it also starts the loading a browser puts off until Play
  void el.play()?.catch(() => undefined);
}
