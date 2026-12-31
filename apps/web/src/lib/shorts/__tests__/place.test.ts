import { keepPlace, keptPlace } from '../place';

beforeEach(() => window.history.replaceState({ other: 1 }, '', '/en/shorts'));

it('gives the place back on the entry it was kept on, and only for that list', () => {
  keepPlace('all', { top: 900 });
  expect(window.history.state).toMatchObject({ other: 1 });
  expect(keptPlace('all')).toEqual({ top: 900 });
  expect(keptPlace('home-shorts')).toBeUndefined();
});

it('has none for the same page opened anew', () => {
  keepPlace('all', { top: 900 });
  window.history.pushState({}, '', '/en/shorts');
  expect(keptPlace('all')).toBeUndefined();
});

it('forgets the oldest', () => {
  keepPlace('all', { top: 1 });
  const first = window.history.state;
  for (let i = 0; i < 10; i++) keepPlace('all', { top: i });
  window.history.replaceState(first, '');
  expect(keptPlace('all')).toBeUndefined();
});
