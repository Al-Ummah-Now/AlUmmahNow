import { cardLoading } from '../HomeGrid';

const row = (hasHero: boolean, belowRails?: boolean) => [0, 1, 2, 3, 20].map((index) => cardLoading(index, hasHero, belowRails));

it('loads only the first cards at once, the first with priority when there is no hero', () => {
  expect(row(false)).toEqual(['high', 'eager', 'eager', undefined, undefined]);
  expect(row(true)).toEqual(['eager', 'eager', 'eager', undefined, undefined]);
});

it('loads no card at once under the rails, where the grid is far down the page', () => {
  expect(row(true, true)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  expect(row(false, true)).toEqual([undefined, undefined, undefined, undefined, undefined]);
});
