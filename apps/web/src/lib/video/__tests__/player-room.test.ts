import { takenByPage } from '../player-room';

/** A 900px screen with a 64px sticky header, and a player at `top` */
function page({ top, tabs = 0, scrollY = 0 }: { top: number; tabs?: number; scrollY?: number }): number {
  document.body.innerHTML = '<header style="position:sticky"></header><nav class="tabbar"></nav><div id="player"></div>';
  const box = (selector: string, rect: Partial<DOMRect>) => {
    const el = document.querySelector<HTMLElement>(selector)!;
    el.getBoundingClientRect = () => rect as DOMRect;
    return el;
  };
  box('header', { bottom: 64 });
  box('.tabbar', { height: tabs });
  Object.assign(window, { innerHeight: 900, scrollY });
  return takenByPage(box('#player', { top: top - scrollY }));
}

describe('what a page takes from the height of its player', () => {
  it('is the header, what stands above the player and a gap under it', () => {
    expect(page({ top: 80 })).toBe(64 + 16 + 16);
    expect(page({ top: 273 })).toBe(273 + 16);
  });
  it('is the tab bar too on phones', () => {
    expect(page({ top: 80, tabs: 56 })).toBe(80 + 56 + 16);
  });
  it('does not change when the page is scrolled', () => {
    expect(page({ top: 273, scrollY: 200 })).toBe(273 + 16);
  });
  it('leaves the whole screen to a player far down the page', () => {
    expect(page({ top: 1500 })).toBe(64 + 16 + 16);
  });
});
