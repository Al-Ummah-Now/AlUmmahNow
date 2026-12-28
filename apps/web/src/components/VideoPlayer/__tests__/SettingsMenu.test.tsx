/**
 * The settings panel against a small fake of the Video.js API it uses: opening from the gear,
 * the root rows and their values, submenus, applying a choice, and keyboard use in both directions.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Player } from 'video.js';
import { SettingsMenu, wholeRowEndPadding } from '../SettingsMenu';
import { SETTINGS_TOGGLE_EVENT } from '@/lib/video/components';
import { liftQuranCredits } from '@/lib/video/quran-credit';

function fakePlayer({ live = false, tracked }: { live?: boolean; tracked?: boolean } = {}) {
  const el = document.createElement('div');
  el.innerHTML = '<div class="vjs-control-bar"><button class="vjs-fanous-settings" aria-expanded="false"></button></div>';
  document.body.appendChild(el);
  const handlers = new Map<string, Set<() => void>>();
  let rate = 1;
  const levels = Object.assign(
    [
      { height: 360, enabled: true },
      { height: 720, enabled: true },
    ],
    { selectedIndex: 1, on: jest.fn(), off: jest.fn() },
  );
  const text = [
    { kind: 'subtitles', label: 'English', language: 'en', mode: 'disabled' },
    { kind: 'subtitles', label: 'العربية', language: 'ar', mode: 'disabled' },
  ];
  const classes = new Set<string>();
  let style: Record<string, unknown> = {};
  const captionStyle = { getValues: () => style, setDefaults: () => { style = {}; }, setValues: (v: Record<string, unknown>) => { style = v; }, saveSettings: jest.fn(), updateDisplay: jest.fn() };
  const player = {
    el: () => el,
    on: (e: string, f: () => void) => { if (!handlers.has(e)) handlers.set(e, new Set()); handlers.get(e)!.add(f); },
    off: (e: string, f: () => void) => handlers.get(e)?.delete(f),
    trigger: (e: string) => handlers.get(e)?.forEach((f) => f()),
    addClass: (c: string) => classes.add(c),
    removeClass: (c: string) => classes.delete(c),
    userActive: jest.fn(() => true),
    options_: { inactivityTimeout: 4000, playbackRates: [0.5, 1, 1.5, 2] },
    qualityLevels: () => levels,
    textTracks: () => text,
    audioTracks: () => [],
    playbackRate: (r?: number) => { if (r !== undefined) rate = r; return rate; },
    getChild: (n: string) => (n === 'textTrackSettings' ? captionStyle : undefined),
    // A live window shorter than the tracker's threshold leaves the tracker off
    liveTracker: { isLive: () => live && (tracked ?? true) },
    duration: () => (live ? Infinity : 90),
  };
  return { player, el, levels, text, classes, captionStyle, rate: () => rate };
}

function openMenu(f: ReturnType<typeof fakePlayer>) {
  act(() => f.player.trigger(SETTINGS_TOGGLE_EVENT));
  return screen.getByTestId('player-settings-menu');
}

const rowIds = () => Array.from(document.querySelectorAll('[data-testid="player-settings-menu"] [role^="menuitem"]')).map((el) => (el as HTMLElement).dataset.row);

afterEach(() => { document.body.innerHTML = ''; });

describe('SettingsMenu', () => {
  it('opens from the gear in the player layer outside the frame, keeps the controls up, and focuses the first row', () => {
    const f = fakePlayer();
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    expect(screen.queryByTestId('player-settings-menu')).toBeNull();
    const menu = openMenu(f);
    // Portalled out of the clipped frame, so the page never draws over it
    expect(f.el.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(menu).toHaveAttribute('data-player-layer');
    expect(menu.style.right).not.toBe('');
    expect(menu.style.bottom).not.toBe('');
    expect(menu).toHaveAttribute('role', 'menu');
    expect(f.classes.has('vjs-menu-open')).toBe(true);
    expect(f.player.options_.inactivityTimeout).toBe(0);
    expect(f.el.querySelector('.vjs-fanous-settings')).toHaveAttribute('aria-expanded', 'true');
    expect(rowIds()).toEqual(['quality', 'speed', 'captions', 'shortcuts']);
    expect(document.activeElement).toHaveAttribute('data-row', 'quality');
    // Current values on the end side
    const quality = document.querySelector('[data-row="quality"] .vjs-fanous-mi-value');
    expect(quality).toHaveTextContent('Auto (720p)');
    // The bracketed Latin run is isolated left to right, so an Arabic row never mirrors one bracket
    expect(quality?.querySelector('bdi')).toHaveAttribute('dir', 'ltr');
    expect(quality?.querySelector('bdi')).toHaveTextContent('(720p)');
    expect(screen.getByText('Normal')).toBeInTheDocument();
  });

  it('stays on screen when the top of the frame is scrolled out of view', () => {
    const f = fakePlayer();
    // A 1280x720 frame whose top is 500px above a 900px viewport; its bar is 100px tall
    const rect = (x: number, y: number, w: number, h: number) => ({ x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON: () => ({}) }) as DOMRect;
    f.el.getBoundingClientRect = () => rect(80, -500, 1280, 720);
    const bar = f.el.querySelector<HTMLElement>('.vjs-control-bar')!;
    Object.defineProperty(bar, 'offsetHeight', { value: 100 });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    const menu = openMenu(f);
    // Anchored 8px above the bar (bar top at 120px), with only the 104px on screen above that to fill
    expect(menu.style.bottom).toBe(`${900 - 112}px`);
    expect(menu.style.maxHeight).toBe('104px');
    expect(parseFloat(menu.style.height)).toBeLessThanOrEqual(104);
  });

  it('covers a phone-width frame with the bar hidden under it; a wide frame keeps the bar', () => {
    const rect = (x: number, y: number, w: number, h: number) => ({ x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON: () => ({}) }) as DOMRect;
    const phone = fakePlayer();
    phone.el.getBoundingClientRect = () => rect(0, 0, 380, 214);
    const { unmount } = render(<SettingsMenu player={phone.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    const menu = openMenu(phone);
    expect(menu).toHaveAttribute('data-over-bar');
    expect(phone.classes.has('vjs-menu-over-bar')).toBe(true);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(phone.classes.has('vjs-menu-over-bar')).toBe(false);
    unmount();

    const wide = fakePlayer();
    wide.el.getBoundingClientRect = () => rect(0, 0, 1280, 720);
    render(<SettingsMenu player={wide.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    openMenu(wide);
    expect(wide.classes.has('vjs-menu-over-bar')).toBe(false);
  });

  it('opens a submenu with a back row and check marks, applies the choice and returns', () => {
    const f = fakePlayer();
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    openMenu(f);
    fireEvent.click(document.querySelector('[data-row="quality"]')!);
    expect(rowIds()).toEqual(['back', 'auto', '720', '360']);
    expect(document.querySelector('[data-row="auto"]')).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toHaveAttribute('data-row', 'auto');
    fireEvent.click(document.querySelector('[data-row="360"]')!);
    expect(f.levels.map((l) => l.enabled)).toEqual([true, false]);
    // Back on the root, focus on the row we came from, value updated
    expect(rowIds()[0]).toBe('quality');
    expect(document.activeElement).toHaveAttribute('data-row', 'quality');
    expect(screen.getByText('360p')).toBeInTheDocument();
  });

  it('changes speed and captions, and opens caption style from the captions submenu', () => {
    const f = fakePlayer();
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    openMenu(f);
    fireEvent.click(document.querySelector('[data-row="speed"]')!);
    fireEvent.click(document.querySelector('[data-row="1.5"]')!);
    expect(f.rate()).toBe(1.5);
    fireEvent.click(document.querySelector('[data-row="captions"]')!);
    expect(rowIds()).toEqual(['back', 'off', '0', '1', 'extra']);
    fireEvent.click(document.querySelector('[data-row="1"]')!);
    expect(f.text.map((t) => t.mode)).toEqual(['disabled', 'showing']);
    fireEvent.click(document.querySelector('[data-row="captions"]')!);
    fireEvent.click(document.querySelector('[data-row="extra"]')!);
    expect(screen.queryByTestId('player-settings-menu')).toBeNull();
    const dialog = screen.getByRole('dialog', { name: 'Caption style' });
    // Outside the clipped frame; a choice is applied and kept at once
    expect(f.el.contains(dialog)).toBe(false);
    fireEvent.click(screen.getByRole('radio', { name: 'High contrast' }));
    expect(f.captionStyle.getValues()).toMatchObject({ color: '#FF0', backgroundOpacity: '1' });
    expect(f.captionStyle.saveSettings).toHaveBeenCalledTimes(1);
    expect(f.captionStyle.updateDisplay).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(f.el.querySelector('.vjs-fanous-settings'));
  });

  it('caption style names every choice in Arabic, and vowel marks is an option beside the font', () => {
    const f = fakePlayer();
    render(<SettingsMenu player={f.player as unknown as Player} lang="ar" onShowShortcuts={jest.fn()} />);
    openMenu(f);
    fireEvent.click(document.querySelector('[data-row="captions"]')!);
    fireEvent.click(document.querySelector('[data-row="extra"]')!);
    const dialog = screen.getByRole('dialog', { name: 'نمط الترجمة' });
    expect(dialog).toHaveAttribute('dir', 'rtl');
    const names = screen.getAllByRole('radio', { hidden: true }).map((r) => r.closest('label')!.cloneNode(true) as HTMLElement).map((l) => { l.querySelectorAll('[aria-hidden]').forEach((x) => x.remove()); return l.textContent; });
    expect(names.length).toBeGreaterThan(39);
    for (const name of names) expect(name).toMatch(/^[\u0600-\u06FF ]+$/);
    const marks = screen.getByRole('switch', { name: 'بالتشكيل' });
    expect(marks).toHaveAccessibleDescription(/وقد يقع فيها خطأ/);
    expect(marks).not.toBeChecked();
    fireEvent.click(marks);
    expect(marks).toBeChecked();
    expect(f.captionStyle).toMatchObject({ vowelMarks: true });
    expect(f.captionStyle.getValues()).toMatchObject({ fontFamily: 'proportionalSansSerif' });
    fireEvent.click(screen.getByRole('radio', { name: 'كلاسيكي' }));
    expect(f.captionStyle.getValues()).toMatchObject({ fontFamily: 'proportionalSerif' });
    expect(marks).toBeChecked();
    // A colour for a hidden band shows the band; Reset puts everything back
    fireEvent.click(screen.getByTestId('caption-style-more'));
    fireEvent.click(document.querySelector('[role="radiogroup"][aria-label="لون الشريط"] [data-value="#F00"] input')!);
    expect(f.captionStyle.getValues()).toMatchObject({ windowColor: '#F00', windowOpacity: '1' });
    fireEvent.click(screen.getByTestId('caption-style-reset'));
    expect(f.captionStyle.getValues()).toMatchObject({ fontFamily: 'proportionalSansSerif', windowOpacity: '0', windowColor: '#000' });
    expect(marks).not.toBeChecked();
    expect(f.captionStyle).toMatchObject({ vowelMarks: false });
  });

  it('has no shortcuts row where the player has none (the live page)', () => {
    const f = fakePlayer();
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" />);
    openMenu(f);
    expect(rowIds()).toEqual(['quality', 'speed', 'captions']);
  });

  it('offers the shown caption track as a download (one language per file); none with captions off or no URL', () => {
    const f = fakePlayer();
    const url = jest.fn((l: string) => (l === 'ar' ? `https://api.test/api/videos/v1/subtitles/${l}/download` : null));
    render(<SettingsMenu player={f.player as unknown as Player} lang="ar" captionDownloadUrl={url} onShowShortcuts={jest.fn()} />);
    openMenu(f);
    fireEvent.click(document.querySelector('[data-row="captions"]')!);
    expect(rowIds()).toEqual(['back', 'off', '0', '1', 'extra']);
    fireEvent.click(document.querySelector('[data-row="1"]')!);
    fireEvent.click(document.querySelector('[data-row="captions"]')!);
    expect(rowIds()).toEqual(['back', 'off', '0', '1', 'extra', 'download']);
    const link = screen.getByTestId('player-download-captions');
    expect(link).toHaveAttribute('href', 'https://api.test/api/videos/v1/subtitles/ar/download');
    expect(link).toHaveAttribute('download');
    expect(link).toHaveTextContent('تنزيل الترجمة');
    fireEvent.click(link);
    expect(screen.queryByTestId('player-settings-menu')).toBeNull();
    // English has no download URL here: no row
    openMenu(f);
    fireEvent.click(document.querySelector('[data-row="captions"]')!);
    fireEvent.click(document.querySelector('[data-row="0"]')!);
    fireEvent.click(document.querySelector('[data-row="captions"]')!);
    expect(rowIds()).not.toContain('download');
  });

  it('lists Quran Foundation’s credit, linked, while the shown track has Quran text from QF (QF 2026-11-23)', () => {
    const f = fakePlayer();
    // The Arabic track carries a cue with QF text; the web player has lifted its credit line
    Object.assign(f.text[1]!, { cues: [{ text: '﴿قُلْ هُوَ ٱللَّهُ أَحَدٌ﴾\n\u200fالمصدر: مؤسسة القرآن' }] });
    liftQuranCredits(f.text[1] as never);
    render(<SettingsMenu player={f.player as unknown as Player} lang="ar" onShowShortcuts={jest.fn()} />);
    openMenu(f);
    fireEvent.click(document.querySelector('[data-row="captions"]')!);
    expect(rowIds()).not.toContain('source');
    fireEvent.click(document.querySelector('[data-row="1"]')!);
    fireEvent.click(document.querySelector('[data-row="captions"]')!);
    expect(rowIds()).toEqual(['back', 'off', '0', '1', 'extra', 'source']);
    const link = screen.getByTestId('player-menu-quran-credit');
    expect(link).toHaveAttribute('href', 'https://quran.foundation/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener');
    expect(link).toHaveTextContent('المصدر: مؤسسة القرآن');
    expect(link).toHaveAccessibleName('المصدر: مؤسسة القرآن (يفتح في علامة تبويب جديدة)');
    // The English track has no QF text: no credit
    fireEvent.click(document.querySelector('[data-row="0"]')!);
    fireEvent.click(document.querySelector('[data-row="captions"]')!);
    expect(rowIds()).not.toContain('source');
  });

  it('hides speed for live streams', () => {
    const f = fakePlayer({ live: true });
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    openMenu(f);
    expect(rowIds()).toEqual(['quality', 'captions', 'shortcuts']);
  });

  it('hides speed for a live stream whose window is too short for the live tracker', () => {
    const f = fakePlayer({ live: true, tracked: false });
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    openMenu(f);
    expect(rowIds()).toEqual(['quality', 'captions', 'shortcuts']);
  });

  it('is keyboard navigable: arrows move and wrap, the end arrow opens, Escape goes back then closes', () => {
    const f = fakePlayer();
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    const menu = openMenu(f);
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toHaveAttribute('data-row', 'shortcuts');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toHaveAttribute('data-row', 'speed');
    fireEvent.keyDown(menu, { key: 'ArrowRight' });
    expect(rowIds()[0]).toBe('back');
    expect(document.activeElement).toHaveAttribute('data-row', '1');
    fireEvent.keyDown(screen.getByTestId('player-settings-menu'), { key: 'Escape' });
    expect(document.activeElement).toHaveAttribute('data-row', 'speed');
    fireEvent.keyDown(screen.getByTestId('player-settings-menu'), { key: 'Escape' });
    expect(screen.queryByTestId('player-settings-menu')).toBeNull();
    expect(document.activeElement).toBe(f.el.querySelector('.vjs-fanous-settings'));
    expect(f.classes.has('vjs-menu-open')).toBe(false);
    expect(f.player.options_.inactivityTimeout).toBe(4000);
  });

  it('mirrors in Arabic: the left arrow opens and the right arrow goes back', () => {
    const f = fakePlayer();
    render(<SettingsMenu player={f.player as unknown as Player} lang="ar" onShowShortcuts={jest.fn()} />);
    const menu = openMenu(f);
    expect(menu).toHaveAttribute('dir', 'rtl');
    fireEvent.keyDown(menu, { key: 'ArrowLeft' });
    expect(rowIds()[0]).toBe('back');
    fireEvent.keyDown(screen.getByTestId('player-settings-menu'), { key: 'ArrowRight' });
    expect(rowIds()[0]).toBe('quality');
  });

  it('stops keys at the menu so page-level shortcuts do not see them, and closes on an outside press', () => {
    const f = fakePlayer();
    const onKey = jest.fn();
    document.addEventListener('keydown', onKey);
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    const menu = openMenu(f);
    fireEvent.keyDown(menu, { key: 'k' });
    document.removeEventListener('keydown', onKey);
    expect(onKey).not.toHaveBeenCalled();
    // Player-element shortcuts are kept out by keyboard-scope (focus inside role=menu)
    expect(menu.closest('[role="menu"]')).toBe(menu);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('player-settings-menu')).toBeNull();
  });

  it('a press on the video only dismisses the menu: the click after it never reaches the player', () => {
    const f = fakePlayer();
    const video = document.createElement('video');
    f.el.appendChild(video);
    const onPlayerClick = jest.fn();
    video.addEventListener('click', onPlayerClick);
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" onShowShortcuts={jest.fn()} />);
    openMenu(f);
    fireEvent.pointerDown(video);
    expect(screen.queryByTestId('player-settings-menu')).toBeNull();
    fireEvent.click(video);
    expect(onPlayerClick).not.toHaveBeenCalled();
    // Only that one click: the next one plays or pauses as usual
    fireEvent.click(video);
    expect(onPlayerClick).toHaveBeenCalledTimes(1);

    // A press outside the player closes the menu without eating anything
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    const onOutside = jest.fn();
    outside.addEventListener('click', onOutside);
    openMenu(f);
    fireEvent.pointerDown(outside);
    fireEvent.click(outside);
    expect(onOutside).toHaveBeenCalledTimes(1);
  });

  it('opens the shortcuts dialog from its row', () => {
    const f = fakePlayer();
    const onShow = jest.fn();
    render(<SettingsMenu player={f.player as unknown as Player} lang="en" onShowShortcuts={onShow} />);
    openMenu(f);
    fireEvent.click(document.querySelector('[data-row="shortcuts"]')!);
    expect(onShow).toHaveBeenCalled();
    expect(screen.queryByTestId('player-settings-menu')).toBeNull();
  });
});

describe('wholeRowEndPadding', () => {
  // Rows 44px apart starting under a 50px back row that sticks with its bottom at 44px
  const rows = [50, 94, 138, 182, 226, 270];
  it('adds just enough room that the furthest scroll puts a whole row under the pinned back row', () => {
    // Row tops reach the back row's bottom at scrolls 6, 50, 94, 138…: a range of 60 left 10px of a
    // row showing under the back row; 34px more ends the range at 94, the third row's top
    expect(wholeRowEndPadding(rows, 44, 60)).toBe(34);
  });
  it('adds nothing when the range already ends on a row, or nothing scrolls', () => {
    expect(wholeRowEndPadding(rows, 44, 94)).toBe(0);
    expect(wholeRowEndPadding(rows, 44, 0)).toBe(0);
  });
  it('gives the same end in both languages for the same rows, whatever the leftover space', () => {
    expect(70 + wholeRowEndPadding(rows, 44, 70)).toBe(94);
    expect(57 + wholeRowEndPadding(rows, 44, 57)).toBe(94);
  });
});
