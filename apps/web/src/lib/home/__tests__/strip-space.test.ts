/** The place kept for the prayer strip at the top of Home: as tall as it was, before the first paint. */
import { leaveStripSpace, rememberStripSpace, restoreStripSpace, STRIP_SPACE_KEY, STRIP_SPACE_SCRIPT, STRIP_SPACE_VAR } from '../strip-space';

const root = document.documentElement;
const kept = () => root.style.getPropertyValue(STRIP_SPACE_VAR);
const nextVisit = () => {
  root.removeAttribute('style');
  new Function(STRIP_SPACE_SCRIPT)();
  return kept();
};

beforeEach(() => {
  localStorage.clear();
  root.removeAttribute('style');
});

it('is as tall as the strip was, and gone once this device shows none', () => {
  rememberStripSpace(61.6);
  expect(kept()).toBe('62px');
  expect(nextVisit()).toBe('62px');
  root.removeAttribute('style');
  restoreStripSpace();
  expect(kept()).toBe('62px');
  rememberStripSpace(null);
  // The open page does not move: only the next one is without
  expect(kept()).toBe('62px');
  leaveStripSpace();
  expect(kept()).toBe('');
  expect(nextVisit()).toBe('');
});

it.each(['', 'abc', '9999', '241', '12;color:red', '-5'])('keeps no place for a stored %p', (value) => {
  localStorage.setItem(STRIP_SPACE_KEY, value);
  expect(nextVisit()).toBe('');
});
