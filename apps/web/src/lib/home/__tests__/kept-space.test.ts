/** The places kept on Home for the prayer strip and the Ramadan row: as tall as they were, before the first paint. */
import { KEPT_PLACES, KEPT_SPACE_SCRIPT, leaveSpace, rememberSpace, restoreSpace, type KeptPlace } from '../kept-space';

const root = document.documentElement;
const kept = (place: KeptPlace) => root.style.getPropertyValue(KEPT_PLACES[place].variable);
const nextVisit = () => {
  root.removeAttribute('style');
  new Function(KEPT_SPACE_SCRIPT)();
};

beforeEach(() => {
  localStorage.clear();
  root.removeAttribute('style');
});

it.each(['strip', 'ramadan'] as const)('the %s is as tall as it was, and gone once this device shows none', (place) => {
  const other = place === 'strip' ? 'ramadan' : 'strip';
  rememberSpace(place, 61.6);
  expect(kept(place)).toBe('62px');
  nextVisit();
  expect([kept(place), kept(other)]).toEqual(['62px', '']);
  root.removeAttribute('style');
  restoreSpace(place);
  expect(kept(place)).toBe('62px');
  rememberSpace(place, null);
  // The open page does not move: only the next one is without
  expect(kept(place)).toBe('62px');
  leaveSpace(place);
  expect(kept(place)).toBe('');
  nextVisit();
  expect(kept(place)).toBe('');
});

it.each(['', 'abc', '9999', '721', '12;color:red', '-5'])('keeps no place for a stored %p', (value) => {
  for (const { key } of Object.values(KEPT_PLACES)) localStorage.setItem(key, value);
  nextVisit();
  expect([kept('strip'), kept('ramadan')]).toEqual(['', '']);
});
