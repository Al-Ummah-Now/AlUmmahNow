import { LETTERBOX_VAR, keepCaptionsOverBar } from '../caption-area';

/** Video.js's own step: it writes the black bars' height on the caption box, both ends */
function setUp(bars: () => string) {
  const player = document.createElement('div');
  const box = document.createElement('div');
  const display = {
    el: () => box,
    updateDisplayOverlay() {
      box.style.setProperty('inset-block-start', bars());
      box.style.setProperty('inset-block-end', bars());
    },
  };
  keepCaptionsOverBar({ el: () => player, getChild: (name) => (name === 'textTrackDisplay' ? display : undefined) });
  return { player, box, display };
}

it('leaves the distance from the bottom to the stylesheet, which gets the height of the black bars', () => {
  let bars = '40px';
  const { player, box, display } = setUp(() => bars);
  display.updateDisplayOverlay();
  expect(player.style.getPropertyValue(LETTERBOX_VAR)).toBe('40px');
  expect(box.style.getPropertyValue('inset-block-start')).toBe('40px');
  expect(box.style.getPropertyValue('inset-block-end')).toBe('');
  bars = '';
  display.updateDisplayOverlay();
  expect(player.style.getPropertyValue(LETTERBOX_VAR)).toBe('0px');
});

it('does nothing without a caption display', () => {
  expect(() => keepCaptionsOverBar({ el: () => document.createElement('div'), getChild: () => undefined })).not.toThrow();
});
