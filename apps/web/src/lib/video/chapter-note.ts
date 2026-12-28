import { GESTURE_HINT_SELECTOR } from './gesture-hint';

/**
 * The "Current chapter" note never covers a caption (docs/specs/VIDEO-PLAYER.md section 4, Chapters).
 * Captions stand where the caption file, the viewer's caption size and the controls put them, so on a
 * phone, or at a large size anywhere, they reach the top corner the note uses. No distance in the
 * stylesheet can rule that out: the two boxes are compared while the note is on screen.
 */

/** Room kept between the note and the nearest caption */
const CLEARANCE = 4;

/** The drawn background of each caption on screen: Video.js's cue box itself is as wide as the picture */
const CAPTIONS = '.vjs-text-track-display .vjs-text-track-cue > div';

/** Whether the note's place is taken: a caption reaches into it, or the first-run touch hint is up (it is there once per device) */
export function noteGivesWay(note: HTMLElement): boolean {
  if (note.parentElement?.querySelector(GESTURE_HINT_SELECTOR)) return true;
  const captions = note.parentElement?.querySelectorAll<HTMLElement>(CAPTIONS);
  if (!captions?.length) return false;
  const n = note.getBoundingClientRect();
  return [...captions].some((caption) => {
    const c = caption.getBoundingClientRect();
    return (
      c.width > 0 && c.height > 0 &&
      c.left < n.right + CLEARANCE && c.right > n.left - CLEARANCE &&
      c.top < n.bottom + CLEARANCE && c.bottom > n.top - CLEARANCE
    );
  });
}

/**
 * Calls `onReach` once, when the note has to give way. Looks before every paint: a caption moves with
 * the playback time, its size, the controls and the frame, and some of these are CSS transitions that
 * tell no one. Returns the way to stop looking.
 */
export function watchNote(note: HTMLElement, onReach: () => void): () => void {
  let frame = requestAnimationFrame(function look() {
    if (noteGivesWay(note)) onReach();
    else frame = requestAnimationFrame(look);
  });
  return () => cancelAnimationFrame(frame);
}
