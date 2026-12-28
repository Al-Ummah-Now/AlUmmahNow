import React, { useState } from 'react';
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TagField } from '../TagField';
import type { TagFieldValue } from '@/lib/tags/field';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar'
      ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
      : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang,
    isRTL: mockLang === 'ar',
  }),
}));
const mockSuggest = jest.fn();
const mockCounterparts = jest.fn();
jest.mock('@/lib/api/tag-client', () => ({
  getTagSuggestions: (...args: unknown[]) => mockSuggest(...args),
  getTagCounterparts: (...args: unknown[]) => mockCounterparts(...args),
}));

const onChange = jest.fn();
function Harness({ start = [], ...props }: { start?: string[] } & Partial<React.ComponentProps<typeof TagField>>) {
  const [value, setValue] = useState<TagFieldValue>({ tags: start, draft: '' });
  return <TagField channelId="c1" testId="tags" {...props} value={value} onChange={(next) => { onChange(next); setValue(next); }} />;
}
const input = () => screen.getByTestId<HTMLInputElement>('tags');
const chips = () => screen.queryAllByTestId('tags-tag').map((el) => el.textContent);
const write = (value: string) => fireEvent.change(input(), { target: { value } });
const paste = (text: string) => {
  const event = createEvent.paste(input(), { clipboardData: { getData: () => text } });
  fireEvent(input(), event);
  return event;
};
const offers = () => screen.queryAllByTestId('tags-other-language-item').map((el) => el.textContent);

beforeEach(() => {
  mockLang = 'en';
  jest.clearAllMocks();
  mockSuggest.mockResolvedValue([]);
  mockCounterparts.mockResolvedValue([]);
});

describe('TagField', () => {
  it('pastes a list as tags at once; a plain word stays to be edited', () => {
    render(<Harness />);
    expect(paste('#fiqh #salah, prayer\nفقه').defaultPrevented).toBe(true);
    expect(chips()).toEqual(['fiqh', 'salah', 'prayer', 'فقه']);
    expect(input()).toHaveValue('');
    expect(paste('Friday sermon').defaultPrevented).toBe(false);
  });

  it('Enter, a comma and leaving the field add what is typed', () => {
    render(<Harness />);
    write('Friday sermon');
    fireEvent.keyDown(input(), { key: 'Enter' });
    write('fiqh,');
    write('  seerah ');
    fireEvent.blur(input());
    expect(chips()).toEqual(['Friday sermon', 'fiqh', 'seerah']);
  });

  it('leaving by a press adds the text only once the press is over', () => {
    jest.useFakeTimers();
    render(<Harness />);
    write('fiqh');
    fireEvent.pointerDown(document.body);
    fireEvent.blur(input());
    expect(chips()).toEqual([]);
    fireEvent.pointerUp(window);
    act(() => { jest.runAllTimers(); });
    expect(chips()).toEqual(['fiqh']);
    jest.useRealTimers();
  });

  it('keeps a tag that is too long in the box, says why, and adds the others', () => {
    render(<Harness />);
    const long = 'x'.repeat(60);
    paste(`fiqh, ${long}, salah`);
    expect(chips()).toEqual(['fiqh', 'salah']);
    expect(input()).toHaveValue(long);
    expect(input()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('tags-problem')).toHaveTextContent('This is too long for a tag: 50 characters at most.');
    write('short');
    expect(screen.queryByTestId('tags-problem')).toBeNull();
  });

  it('says so when no more tags fit, in Arabic too', () => {
    mockLang = 'ar';
    render(<Harness start={Array.from({ length: 30 }, (_, i) => `t${i}`)} />);
    write('one more');
    expect(screen.getByTestId('tags-problem')).toHaveTextContent('يمكنك إضافة ٣٠ وسمًا على الأكثر');
  });

  it('removes a tag by its button, and the last one with Backspace in an empty box', () => {
    render(<Harness start={['one', 'two', 'three']} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag one' }));
    expect(chips()).toEqual(['two', 'three']);
    write('x');
    fireEvent.keyDown(input(), { key: 'Backspace' });
    expect(chips()).toEqual(['two', 'three']);
    write('');
    fireEvent.keyDown(input(), { key: 'Backspace' });
    expect(chips()).toEqual(['two']);
  });

  it('a long tag has its whole text in the tooltip and in its own direction and language', () => {
    const tag = 'محاضرات في السيرة النبوية';
    render(<Harness start={[tag]} />);
    expect(screen.getByTestId('tags-tag')).toHaveAttribute('title', tag);
    expect(screen.getByText(tag)).toHaveAttribute('lang', 'ar');
  });

  it('suggests the channel’s tags before typing, then matches with the glossary, never one already there', async () => {
    mockSuggest.mockImplementation(async (_channel: string, q: string) => (q
      ? [{ tag: 'Salah', language: 'en', source: 'glossary' }, { tag: 'fiqh', language: 'en', source: 'channel' }]
      : [{ tag: 'fiqh', language: 'en', source: 'channel' }, { tag: 'Seerah', language: 'en', source: 'channel' }]));
    render(<Harness start={['Fiqh']} />);
    expect(mockSuggest).not.toHaveBeenCalled();
    fireEvent.focus(input());
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Seerah']);
    write('sal');
    await waitFor(() => expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Salah']));
    fireEvent.click(screen.getByRole('option'));
    expect(chips()).toEqual(['Fiqh', 'Salah']);
    expect(input()).toHaveValue('');
  });

  it('offers an added tag in the other language: one tap adds it, never by itself', async () => {
    mockCounterparts.mockResolvedValue([{ tag: 'Prayer', language: 'en', counterpart: 'صلاة', counterpartLanguage: 'ar', source: 'glossary' }]);
    render(<Harness />);
    write('Prayer,');
    await waitFor(() => expect(offers()).toEqual(['صلاة· Arabic']));
    expect(mockCounterparts).toHaveBeenCalledWith('c1', ['Prayer']);
    expect(chips()).toEqual(['Prayer']);
    expect(screen.queryByTestId('tags-other-language-add-all')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add tag صلاة, Arabic' }));
    expect(chips()).toEqual(['Prayer', 'صلاة']);
    expect(offers()).toEqual([]);
    // The offered tag's own counterpart is there already: nothing more is asked
    expect(mockCounterparts).toHaveBeenCalledTimes(1);
  });

  it('several at once: "Add all"; a dismissed one stays away; one without a counterpart is not shown', async () => {
    mockCounterparts.mockImplementation(async (_channel: string, tags: string[]) => tags.map((tag) => {
      const ar = ({ fasting: 'صيام', hajj: 'الحج', zakat: 'زكاة' } as Record<string, string>)[tag];
      return { tag, language: 'en', counterpart: ar ?? null, counterpartLanguage: ar ? 'ar' : null, source: ar ? 'glossary' : null };
    }));
    render(<Harness />);
    paste('fasting, hajj, zakat, x1');
    await waitFor(() => expect(offers()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss الحج' }));
    expect(offers()).toHaveLength(2);
    fireEvent.click(within(screen.getByTestId('tags-other-language')).getByRole('button', { name: 'Add all' }));
    expect(chips()).toEqual(['fasting', 'hajj', 'zakat', 'x1', 'صيام', 'زكاة']);
    // Its tag removed and added again: still dismissed
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag hajj' }));
    write('hajj,');
    await act(async () => undefined);
    expect(offers()).toEqual([]);
  });

  it('works on without suggestions when the server fails', async () => {
    mockSuggest.mockRejectedValue(new Error('down'));
    mockCounterparts.mockRejectedValue(new Error('down'));
    render(<Harness />);
    fireEvent.focus(input());
    write('fiqh,');
    await act(async () => undefined);
    expect(chips()).toEqual(['fiqh']);
    expect(offers()).toEqual([]);
  });

  it('tags to remove are chosen from a list, with no offers or lookups', () => {
    render(<Harness choices={['old tag', 'x'.repeat(70)]} />);
    fireEvent.focus(input());
    fireEvent.click(screen.getByRole('option', { name: 'x'.repeat(70) }));
    expect(chips()).toEqual(['x'.repeat(70)]);
    expect(mockSuggest).not.toHaveBeenCalled();
    expect(mockCounterparts).not.toHaveBeenCalled();
  });
});
