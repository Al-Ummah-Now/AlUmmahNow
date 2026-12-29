/**
 * The jump to one setting (components/settings/jump.ts) in a page: it waits for a setting that is not there yet, opens
 * what hides it, puts the keyboard on its control, highlights it, and works twice in a row (AUN-960).
 */
import './support/next-navigation-stub';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { JSDOM } from 'jsdom';
import { SETTING_HIGHLIGHT_ATTR, focusSettingAnchor, jumpAgain, jumpToSetting, onJumpAgain } from '../src/components/settings/jump';
import { openDom } from './support/dom';

let dom: JSDOM;
let scrolled: string[];
let cancel: (() => void) | null = null;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const highlightedId = () => document.querySelector(`[${SETTING_HIGHLIGHT_ATTR}]`)?.getAttribute('data-setting') ?? document.querySelector(`[${SETTING_HIGHLIGHT_ATTR}]`)?.id ?? null;
const jump = (anchor: string) => (cancel = jumpToSetting(anchor));

beforeEach(() => {
  dom = openDom();
  const g = globalThis as Record<string, unknown>;
  g.requestAnimationFrame = (f: () => void) => setTimeout(f, 5);
  g.cancelAnimationFrame = clearTimeout;
  scrolled = [];
  dom.window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    scrolled.push(this.getAttribute('data-setting') ?? this.id);
  };
});
afterEach(() => {
  cancel?.();
  cancel = null;
  dom.window.close();
});

const FIELD = '<div data-setting="caps.daily"><label for="d">Daily</label><input id="d"></div>';

describe('jump to a setting', () => {
  it('scrolls to it, focuses its control and highlights it', () => {
    document.body.innerHTML = `<section id="caps">${FIELD}</section>`;
    jump('caps.daily');
    assert.deepEqual(scrolled, ['caps.daily']);
    assert.equal(document.activeElement?.id, 'd');
    assert.equal(highlightedId(), 'caps.daily');
  });

  it('goes to its own control, not to one of a setting inside it', () => {
    const inner = '<label data-setting="caps.none"><input type="checkbox" id="none"></label>';
    document.body.innerHTML = `<section id="caps"><div data-setting="caps.daily">${inner}<input id="d"></div></section>`;
    jump('caps.daily');
    assert.equal(document.activeElement?.id, 'd');
    // Without one of its own, the one inside is what there is to set
    document.body.innerHTML = `<section id="caps"><div data-setting="caps.daily">${inner}</div></section>`;
    jump('caps.daily');
    assert.equal(document.activeElement?.id, 'none');
  });

  it('waits for a setting that loads later: the section first, then the setting', async () => {
    document.body.innerHTML = '<section id="caps"><p>Loading</p></section>';
    jump('caps.daily');
    assert.equal(highlightedId(), 'caps');
    await wait(30);
    document.getElementById('caps')!.innerHTML = FIELD;
    await wait(20);
    assert.equal(document.activeElement?.id, 'd');
    assert.equal(highlightedId(), 'caps.daily');
  });

  it('waits when not even the section is there', async () => {
    jump('caps.daily');
    assert.equal(highlightedId(), null);
    document.body.innerHTML = `<section id="caps">${FIELD}</section>`;
    await wait(20);
    assert.equal(document.activeElement?.id, 'd');
  });

  it('stays on the section when the setting never comes', async () => {
    document.body.innerHTML = '<section id="caps"><p>Only admins change this.</p></section>';
    jump('caps.daily');
    await wait(40);
    assert.equal(document.activeElement?.id, 'caps');
    assert.deepEqual(scrolled, ['caps']);
  });

  it('opens a closed <details> and a closed group before it lands', async () => {
    document.body.innerHTML = `<section id="caps"><details>${FIELD}</details></section>`;
    jump('caps.daily');
    assert.equal(document.querySelector('details')!.open, true);
    assert.equal(document.activeElement?.id, 'd');

    document.body.innerHTML = `<section id="caps"><button aria-controls="g" aria-expanded="false">Group</button><div id="g" hidden>${FIELD}</div></section>`;
    document.querySelector('button')!.addEventListener('click', () => (document.getElementById('g')!.hidden = false));
    jump('caps.daily');
    await wait(20);
    assert.equal(document.getElementById('g')!.hidden, false);
    assert.equal(document.activeElement?.id, 'd');
  });

  it('opens the dialog that holds it, once', async () => {
    document.body.innerHTML = '<section id="caps"><button data-setting-opens="caps">Edit</button></section>';
    let opened = 0;
    document.querySelector('button')!.addEventListener('click', () => {
      opened += 1;
      setTimeout(() => document.body.insertAdjacentHTML('beforeend', `<div role="dialog">${FIELD}</div>`), 10);
    });
    jump('caps.daily');
    await wait(50);
    assert.equal(opened, 1);
    assert.equal(document.activeElement?.id, 'd');
  });

  it('lands on the switch that shows a setting that is off', () => {
    document.body.innerHTML = '<section id="caps"><div data-setting="caps.on" data-setting-reveals="caps.daily caps.weekly"><input id="on" type="checkbox"></div></section>';
    jump('caps.weekly');
    assert.equal(document.activeElement?.id, 'on');
    assert.equal(highlightedId(), 'caps.on');
  });

  it('puts the keyboard on the chosen radio, and past a disabled control', () => {
    document.body.innerHTML = '<div data-setting="caps.mode"><input id="r1" type="radio" name="m"><input id="r2" type="radio" name="m" checked></div>';
    jump('caps.mode');
    assert.equal(document.activeElement?.id, 'r2');
    document.body.innerHTML = '<div data-setting="caps.mode"><input id="off" disabled><a id="why" href="/x">Why</a></div>';
    jump('caps.mode');
    assert.equal(document.activeElement?.id, 'why');
  });

  it('works twice in a row for the same setting, by asking again', async () => {
    document.body.innerHTML = `<section id="caps">${FIELD}</section><button id="elsewhere">x</button>`;
    const off = onJumpAgain(() => jump('caps.daily'));
    jumpAgain();
    document.getElementById('elsewhere')!.focus();
    cancel?.();
    document.getElementById('elsewhere')!.focus();
    jumpAgain();
    assert.equal(document.activeElement?.id, 'd');
    assert.equal(highlightedId(), 'caps.daily');
    assert.deepEqual(scrolled, ['caps.daily', 'caps.daily']);
    off();
  });

  it('lets go as soon as the admin scrolls, types or taps', async () => {
    document.body.innerHTML = `<section id="caps">${FIELD}</section><input id="other">`;
    jump('caps.daily');
    window.dispatchEvent(new dom.window.Event('pointerdown'));
    document.getElementById('other')!.focus();
    await wait(40);
    assert.equal(document.activeElement?.id, 'other');
  });

  it('follows the setting when the page draws it again', async () => {
    document.body.innerHTML = `<section id="caps">${FIELD}</section>`;
    jump('caps.daily');
    document.getElementById('caps')!.innerHTML = FIELD;
    await wait(30);
    assert.equal(document.activeElement?.id, 'd');
    assert.equal(highlightedId(), 'caps.daily');
  });

  it('says so when a section is not on the page', () => {
    assert.equal(focusSettingAnchor('nothing'), false);
  });
});
