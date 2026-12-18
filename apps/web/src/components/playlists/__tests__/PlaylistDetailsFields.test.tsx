import React, { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import PlaylistDetailsFields, { EMPTY_PLAYLIST_DETAILS, PlaylistSortFields, type PlaylistDetailsValue } from '../PlaylistDetailsFields';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => mockLang === 'ar'
    ? { t: jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS, lang: 'ar', isRTL: true }
    : { t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false },
}));

afterEach(() => { mockLang = 'en'; });

function Harness({ onValue, sortOnly }: { onValue: (v: PlaylistDetailsValue) => void; sortOnly?: boolean }) {
  const [value, setValue] = useState(EMPTY_PLAYLIST_DETAILS);
  const change = (next: PlaylistDetailsValue) => { setValue(next); onValue(next); };
  return sortOnly
    ? <PlaylistSortFields value={value} onChange={change} idPrefix="t" />
    : <PlaylistDetailsFields value={value} onChange={change} idPrefix="t" />;
}

it('new playlists start manual, public, without field controls', () => {
  render(<Harness onValue={jest.fn()} />);
  expect(screen.getByRole('radio', { name: /Manual/ })).toBeChecked();
  expect(screen.getByRole('radio', { name: /^Public/ })).toBeChecked();
  expect(screen.queryByTestId('sort-field')).toBeNull();
});

it('automatic order: choose the field and the direction, labelled for the field', () => {
  const onValue = jest.fn();
  render(<Harness onValue={onValue} sortOnly />);
  fireEvent.click(screen.getByRole('radio', { name: /Automatic/ }));
  expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ sortMode: 'auto', sortField: 'added', sortDirection: 'desc' }));
  expect(screen.getByTestId('sort-direction-desc')).toHaveTextContent('Newest first');
  expect(screen.getByTestId('sort-direction-desc')).toHaveAttribute('aria-pressed', 'true');

  fireEvent.change(screen.getByTestId('sort-field'), { target: { value: 'title' } });
  expect(screen.getByTestId('sort-direction-asc')).toHaveTextContent('A to Z');
  fireEvent.click(screen.getByTestId('sort-direction-asc'));
  expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ sortMode: 'auto', sortField: 'title', sortDirection: 'asc' }));

  fireEvent.change(screen.getByTestId('sort-field'), { target: { value: 'views' } });
  expect(screen.getByTestId('sort-direction-desc')).toHaveTextContent('Most views first');
  fireEvent.change(screen.getByTestId('sort-field'), { target: { value: 'duration' } });
  expect(screen.getByTestId('sort-direction-asc')).toHaveTextContent('Shortest first');
  fireEvent.change(screen.getByTestId('sort-field'), { target: { value: 'published' } });
  expect(screen.getByTestId('sort-direction-asc')).toHaveTextContent('Oldest first');
  // Every field is offered
  expect(Array.from((screen.getByTestId('sort-field') as HTMLSelectElement).options).map((o) => o.value)).toEqual(['added', 'published', 'title', 'views', 'duration']);
});

it('back to manual hides the field controls', () => {
  const onValue = jest.fn();
  render(<Harness onValue={onValue} sortOnly />);
  fireEvent.click(screen.getByRole('radio', { name: /Automatic/ }));
  fireEvent.click(screen.getByRole('radio', { name: /Manual/ }));
  expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ sortMode: 'manual' }));
  expect(screen.queryByTestId('sort-field')).toBeNull();
});

// #2579: the UI's question was put in both boxes, so in the Arabic box (dir=rtl) the English one read
// "What is this playlist ?about". Each box now asks in its own language, whatever the UI language.
it.each(['en', 'ar'] as const)('each description box asks in its own language (UI %s)', (lang) => {
  mockLang = lang;
  render(<Harness onValue={jest.fn()} />);
  const en = screen.getByTestId('t-description-en');
  const ar = screen.getByTestId('t-description-ar');
  expect(en).toHaveAttribute('placeholder', 'What is this playlist about?');
  expect(en).toHaveAttribute('dir', 'ltr');
  expect(ar).toHaveAttribute('placeholder', 'عمّ تتحدث قائمة التشغيل هذه؟');
  expect(ar).toHaveAttribute('dir', 'rtl');
  // The Arabic box's question has no Latin letters to be laid out right to left
  expect(ar.getAttribute('placeholder')).not.toMatch(/[A-Za-z]/);
});

// #2581: the name boxes follow the same rule; the Arabic one read "Playlist name in Arabic" on the
// English page.
it.each(['en', 'ar'] as const)('each name box asks in its own language (UI %s)', (lang) => {
  mockLang = lang;
  render(<Harness onValue={jest.fn()} />);
  const en = screen.getByTestId('t-title-pair').querySelector('#t-title-en')!;
  const ar = screen.getByTestId('t-title-pair').querySelector('#t-title-ar')!;
  expect(en).toHaveAttribute('placeholder', 'Playlist name in English');
  expect(ar).toHaveAttribute('placeholder', 'اسم القائمة بالعربية');
  expect(ar.getAttribute('placeholder')).not.toMatch(/[A-Za-z]/);
});

it('the name and description pairs go side by side by their own width, not the screen\'s (#2579)', () => {
  render(<Harness onValue={jest.fn()} />);
  for (const pair of ['t-title-pair', 't-description-pair']) {
    const grid = screen.getByTestId(`${pair}-grid`);
    expect(grid.className).toContain('@lg:grid-cols-2');
    expect(grid.className).not.toMatch(/(^|\s)md:grid-cols-2/);
    expect(grid.parentElement).toHaveClass('@container');
  }
});
