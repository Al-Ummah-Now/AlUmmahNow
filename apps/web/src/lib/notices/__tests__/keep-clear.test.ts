/** Where a corner notice goes, and that it follows the page. */
import { keepClear, placeFor, shiftFor, type Box } from '../keep-clear';

const box = (top: number, bottom: number, left = 0, right = 400): Box => ({ top, bottom, left, right });

describe('the place of a notice', () => {
  const own = box(684, 784);

  it('stays where it is when nothing is there', () => {
    expect(shiftFor(own, [box(0, 60), box(600, 670), box(684, 784, 500, 900)], 'bottom', 800)).toBe(0);
  });

  it('goes above the Save bar, and above what it would cover there', () => {
    expect(shiftFor(own, [box(730, 800)], 'bottom', 800)).toBe(-62);
    expect(shiftFor(own, [box(730, 800), box(640, 680)], 'bottom', 800)).toBe(-152);
  });

  it('from the top edge it goes below', () => {
    expect(shiftFor(box(68, 128), [box(0, 60), box(80, 120)], 'top', 800)).toBe(60);
  });

  it('leaves other main buttons free only where there is room', () => {
    const buttons = [box(100, 720)];
    expect(placeFor(own, [box(730, 800)], buttons, 'bottom', 800)).toEqual({ shift: -62, height: 100 });
    expect(placeFor(own, [box(730, 800)], [box(620, 660)], 'bottom', 800)).toEqual({ shift: -172, height: 100 });
  });

  it('becomes lower between the header and the Save bar on a low screen', () => {
    const place = placeFor(box(84, 284), [box(0, 60), box(230, 300)], [], 'bottom', 300);
    expect(place.height).toBeLessThanOrEqual(154);
    expect(place.height).toBeGreaterThanOrEqual(144);
    expect(284 + place.shift).toBe(222);
  });
});

it('has no place when the bars leave none', () => {
  expect(placeFor(box(84, 284), [box(0, 120), box(150, 300)], [], 'bottom', 300).height).toBe(0);
});

it('moves up when a Save bar appears and back when it goes', async () => {
  const at = new Map<Element, DOMRect>();
  jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const r = at.get(this) ?? new DOMRect();
    return new DOMRect(r.x, r.y + Number(/ (-?[\d.]+)px/.exec(this.style?.translate ?? '')?.[1] ?? 0), r.width, r.height);
  });
  const notice = document.createElement('div');
  at.set(notice, new DOMRect(0, window.innerHeight - 116, 360, 100));
  document.body.append(notice);
  const stop = keepClear(notice);
  expect(notice.style.translate).toBe('');

  const bar = document.createElement('div');
  bar.dataset.saveBar = '';
  at.set(bar, new DOMRect(0, window.innerHeight - 70, 1000, 70));
  document.body.append(bar);
  const frames = () => new Promise((resolve) => setTimeout(resolve, 60));
  await frames();
  expect(notice.style.translate).toBe('0 -62px');

  // The bar moves without a scroll or a change of the page's parts (something above it loaded)
  at.set(bar, new DOMRect(0, window.innerHeight - 90, 1000, 70));
  await new Promise((resolve) => setTimeout(resolve, 260));
  expect(notice.style.translate).toBe('0 -82px');

  bar.remove();
  await frames();
  expect(notice.style.translate).toBe('');
  stop!();
});
