/**
 * Where the captions may stand (docs/specs/VIDEO-PLAYER.md section 5): inside the picture and above the
 * controls. When the player is taller than the picture (fullscreen on a 16:10 screen, a phone held
 * upright), Video.js writes the height of the black bars on the caption box itself. That replaces the
 * stylesheet's distance from the bottom, and the captions end up behind the controls. The height goes
 * into a variable instead, and the stylesheet uses the larger of the two.
 */
export const LETTERBOX_VAR = '--fanous-letterbox';

interface OverlayDisplay {
  el(): HTMLElement;
  updateDisplayOverlay?(): void;
}
interface CaptionAreaPlayer {
  el(): HTMLElement;
  getChild(name: string): unknown;
}

export function keepCaptionsOverBar(player: CaptionAreaPlayer): void {
  const display = player.getChild('textTrackDisplay') as OverlayDisplay | undefined;
  const measure = display?.updateDisplayOverlay?.bind(display);
  if (!display || !measure) return;
  display.updateDisplayOverlay = () => {
    measure();
    const { style } = display.el();
    const bar = style.getPropertyValue('inset-block-start');
    player.el().style.setProperty(LETTERBOX_VAR, bar || '0px');
    style.removeProperty('inset-block-end');
  };
}
