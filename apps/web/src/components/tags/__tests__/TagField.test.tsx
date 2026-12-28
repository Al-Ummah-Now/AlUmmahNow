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
const mockFromVideo = jest.fn();
jest.mock('@/lib/api/tag-client', () => ({
  getTagSuggestions: (...args: unknown[]) => mockSuggest(...args),
  getTagCounterparts: (...args: unknown[]) => mockCounterparts(...args),
  getTagsFromVideo: (...args: unknown[]) => mockFromVideo(...args),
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
  mockFromVideo.mockResolvedValue({ status: 'done', suggestions: [] });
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

  it('a press that ends back in the field leaves what is being typed alone', () => {
    jest.useFakeTimers();
    render(<Harness />);
    act(() => input().focus());
    write('ki');
    fireEvent.pointerDown(document.body);
    act(() => input().blur());
    fireEvent.pointerUp(window);
    act(() => input().focus());
    write('kit');
    act(() => { jest.runAllTimers(); });
    expect(chips()).toEqual([]);
    expect(input()).toHaveValue('kit');
    jest.useRealTimers();
  });

  it('keeps a tag that is too long in the box, says why, and adds the others', () => {
    render(<Harness />);
    const long = 'x'.repeat(60);
    paste(`fiqh, ${long}, salah`);
    expect(chips()).toEqual(['fiqh', 'salah']);
    expect(input()).toHaveValue(`${long}, `);
    expect(input()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('tags-problem')).toHaveTextContent('This is too long for a tag: 50 characters at most.');
    write('short');
    expect(screen.queryByTestId('tags-problem')).toBeNull();
  });

  it('a suggestion picked into a full list waits beside what was refused before', async () => {
    mockSuggest.mockImplementation(async (_channel: string, q: string) => (q ? [{ tag: 'Salah', language: 'en', source: 'glossary' }] : []));
    render(<Harness start={Array.from({ length: 30 }, (_, i) => `t${i}`)} />);
    write('fiqh، sal');
    const option = await screen.findByRole('option');
    expect(option).toHaveTextContent('Salah');
    fireEvent.click(option);
    expect(input()).toHaveValue('fiqh، Salah');
    expect(chips()).toHaveLength(30);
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

  it('shows the channel’s most used tags as chips, eight at most, and opens no list until something is typed', async () => {
    mockSuggest.mockImplementation(async (_channel: string, q: string) => (q ? [] : Array.from({ length: 10 }, (_, i) => ({ tag: `topic ${i}`, language: 'en', source: 'channel' }))));
    render(<Harness start={['Topic 0']} />);
    const own = () => screen.queryAllByTestId('tags-channel-tags-item').map((el) => el.textContent);
    await waitFor(() => expect(own()).toEqual(['topic 1', 'topic 2', 'topic 3', 'topic 4', 'topic 5', 'topic 6', 'topic 7', 'topic 8']));
    fireEvent.focus(input());
    fireEvent.click(input());
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(input()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('option')).toBeNull();
    const group = within(screen.getByRole('region', { name: 'Your channel’s tags' }));
    expect(group.queryByRole('button', { name: 'Add all' })).toBeNull();
    fireEvent.click(group.getByRole('button', { name: 'Add tag topic 1' }));
    expect(chips()).toEqual(['Topic 0', 'topic 1']);
    fireEvent.click(group.getByRole('button', { name: 'Dismiss topic 2' }));
    expect(own()).toEqual(['topic 3', 'topic 4', 'topic 5', 'topic 6', 'topic 7', 'topic 8', 'topic 9']);
    write('topic 9');
    expect(input()).toHaveAttribute('aria-expanded', 'true');
    // The list stays under the field, never over what is above it
    expect(screen.getByTestId('autocomplete-popup')).toHaveAttribute('data-fit-below');
    write('');
    expect(input()).toHaveAttribute('aria-expanded', 'false');
  });

  it('a page with many fields asks only once one is used', async () => {
    render(<Harness lookWhenUsed />);
    await act(async () => undefined);
    expect(mockSuggest).not.toHaveBeenCalled();
    fireEvent.focus(input());
    await waitFor(() => expect(mockSuggest).toHaveBeenCalledTimes(1));
  });

  it('lists the channel’s tags and the glossary while typing, never one already there', async () => {
    mockSuggest.mockImplementation(async (_channel: string, q: string) => (q
      ? [{ tag: 'Salah', language: 'en', source: 'glossary' }, { tag: 'fiqh', language: 'en', source: 'channel' }]
      : [{ tag: 'fiqh', language: 'en', source: 'channel' }, { tag: 'Seerah', language: 'en', source: 'channel' }]));
    render(<Harness start={['Fiqh']} />);
    fireEvent.focus(input());
    await waitFor(() => expect(screen.getAllByTestId('tags-channel-tags-item').map((o) => o.textContent)).toEqual(['Seerah']));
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
    // Nothing is added here, so the box doesn't say "Add a tag"
    expect(input()).not.toHaveAttribute('placeholder');
    fireEvent.focus(input());
    expect(screen.queryByRole('option')).toBeNull();
    const group = within(screen.getByRole('region', { name: 'On these videos' }));
    expect(group.queryByRole('button', { name: /^Dismiss/ })).toBeNull();
    fireEvent.click(group.getByRole('button', { name: `Choose tag ${'x'.repeat(70)}` }));
    write('old');
    fireEvent.click(screen.getByRole('option', { name: 'old tag' }));
    expect(chips()).toEqual(['x'.repeat(70), 'old tag']);
    expect(mockSuggest).not.toHaveBeenCalled();
    expect(mockCounterparts).not.toHaveBeenCalled();
  });
});

describe('From this video', () => {
  const VIDEO = { videoId: 'v1', title: { en: 'Fasting in Ramadan', ar: '' }, description: { en: '', ar: '' } };
  const found = (...tags: Array<[string, 'title' | 'description' | 'transcript' | 'translation']>) => tags.map(([tag, source]) => ({ tag, language: 'en', source }));
  const own = () => screen.queryAllByTestId('tags-channel-tags-item').map((el) => el.textContent);
  const items = () => screen.queryAllByTestId('tags-from-video-item').map((el) => el.textContent);
  const wait = async (ms: number) => { await act(async () => { await jest.advanceTimersByTimeAsync(ms); }); };

  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('asks after a pause, says where each tag is from, and adds only on a tap', async () => {
    mockFromVideo.mockResolvedValue({ status: 'done', suggestions: found(['Fasting', 'title'], ['Taqwa', 'transcript'], ['mercy', 'translation']) });
    render(<Harness video={VIDEO} start={['Mercy']} />);
    await wait(1000);
    expect(mockFromVideo).not.toHaveBeenCalled();
    await wait(300);
    expect(mockFromVideo).toHaveBeenCalledWith('c1', { videoId: 'v1', title: { en: 'Fasting in Ramadan' }, description: {}, tags: ['Mercy'] });
    expect(items()).toEqual(['Fasting', 'Taqwa']);
    const group = screen.getByRole('region', { name: 'From this video' });
    const add = within(group).getByRole('button', { name: 'Add tag Taqwa, From the transcript' });
    expect(add).toHaveAttribute('title', 'Taqwa · From the transcript');
    expect(chips()).toEqual(['Mercy']);
    fireEvent.click(add);
    expect(chips()).toEqual(['Mercy', 'Taqwa']);
    expect(items()).toEqual(['Fasting']);
    // Adding a tag asks for its other language, not for the video again
    expect(mockCounterparts).toHaveBeenCalledWith('c1', ['Taqwa']);
    await wait(5000);
    expect(mockFromVideo).toHaveBeenCalledTimes(1);
  });

  it('asks again every 3 seconds while more is coming, new ones after the old, and says so quietly', async () => {
    mockFromVideo
      .mockResolvedValueOnce({ status: 'pending', suggestions: found(['Fasting', 'title'], ['Ramadan', 'title']) })
      .mockResolvedValueOnce({ status: 'pending', suggestions: found(['Fasting', 'title'], ['Ramadan', 'title']) })
      .mockResolvedValue({ status: 'done', suggestions: found(['Taqwa', 'transcript'], ['Ramadan', 'title'], ['Fasting', 'title']) });
    render(<Harness video={VIDEO} />);
    await wait(1300);
    expect(screen.queryByTestId('tags-from-video-pending')).toBeNull();
    await wait(500);
    expect(screen.getByTestId('tags-from-video-pending')).toHaveTextContent('Looking for more…');
    await wait(3000);
    expect(mockFromVideo).toHaveBeenCalledTimes(2);
    await wait(3000);
    expect(items()).toEqual(['Fasting', 'Ramadan', 'Taqwa']);
    expect(screen.queryByTestId('tags-from-video-pending')).toBeNull();
    await wait(10_000);
    expect(mockFromVideo).toHaveBeenCalledTimes(3);
  });

  it('a live stream’s form names the title and description, in Arabic too', async () => {
    mockFromVideo.mockResolvedValue({ status: 'done', suggestions: found(['Fasting', 'title']) });
    const { unmount } = render(<Harness video={VIDEO} isStream />);
    await wait(1300);
    expect(screen.getByRole('region', { name: 'From the title and description' })).toBeInTheDocument();
    unmount();
    mockLang = 'ar';
    render(<Harness video={VIDEO} isStream />);
    await wait(1300);
    expect(screen.getByRole('region', { name: 'من العنوان والوصف' })).toBeInTheDocument();
    expect(screen.queryByText('من هذا المرئي')).toBeNull();
  });

  it('a tag found in the video is not repeated among the channel’s', async () => {
    mockSuggest.mockResolvedValue([{ tag: 'fasting', language: 'en', source: 'channel' }, { tag: 'Fiqh', language: 'en', source: 'channel' }]);
    mockFromVideo.mockResolvedValue({ status: 'done', suggestions: found(['Fasting', 'title']) });
    render(<Harness video={VIDEO} />);
    await wait(100);
    await wait(1200);
    // The channel's came first and stay as they are; the video's only tag is one of them
    expect(own()).toEqual(['fasting', 'Fiqh']);
    expect(screen.queryByTestId('tags-channel-tags-more')).toBeNull();
    fireEvent.focus(input());
    expect(own()).toEqual(['fasting', 'Fiqh']);
    expect(items()).toEqual([]);
  });

  it('keeps one group’s place from the start; what comes later waits behind "Show more", in its order', async () => {
    mockSuggest.mockResolvedValue([{ tag: 'Fiqh', language: 'en', source: 'channel' }]);
    mockFromVideo.mockResolvedValue({ status: 'done', suggestions: found(['Fasting', 'title'], ['Taqwa', 'transcript']) });
    render(<Harness video={VIDEO} />);
    expect(screen.getByTestId('tags-suggestions')).toBeEmptyDOMElement();
    await wait(100);
    await wait(1200);
    expect(own()).toEqual(['Fiqh']);
    expect(items()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(screen.getAllByRole('region').map((el) => el.getAttribute('aria-label'))).toEqual(['Your channel’s tags', 'From this video']);
    expect(items()).toEqual(['Fasting', 'Taqwa']);
    expect(screen.getByRole('button', { name: /^Add tag Fasting/ })).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('shows one line; the tags past it are out of reach until the field is used', async () => {
    const top = jest.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return /Taqwa|mercy/.test(this.textContent ?? '') ? 40 : 0; });
    mockFromVideo.mockResolvedValue({ status: 'done', suggestions: found(['Fasting', 'title'], ['Taqwa', 'transcript'], ['mercy', 'translation']) });
    render(<Harness video={VIDEO} />);
    await wait(1300);
    expect(screen.getAllByTestId('tags-from-video-item').map((el) => el.classList.contains('invisible'))).toEqual([false, true, true]);
    expect(screen.queryByRole('button', { name: 'Add all' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Show more' })).toBeInTheDocument();
    fireEvent.focus(input());
    expect(screen.getAllByTestId('tags-from-video-item').some((el) => el.classList.contains('invisible'))).toBe(false);
    expect(screen.getByRole('button', { name: 'Add all' })).toBeInTheDocument();
    top.mockRestore();
  });

  it.each([['en', 'Suggestions appear here as you type.'], ['ar', 'تظهر الاقتراحات هنا أثناء الكتابة.']] as const)('nothing found: a short line in the same place (%s)', async (lang, words) => {
    mockLang = lang;
    render(<Harness video={VIDEO} />);
    await wait(1100);
    expect(screen.queryByTestId('tags-later')).toBeNull();
    await wait(200);
    expect(screen.getByTestId('tags-later')).toHaveTextContent(words);
  });

  it('stops after a minute, and stops at once on a failure', async () => {
    mockFromVideo.mockResolvedValue({ status: 'pending', suggestions: [] });
    const { unmount } = render(<Harness video={VIDEO} />);
    await wait(1300 + 60_000);
    const calls = mockFromVideo.mock.calls.length;
    expect(calls).toBe(21);
    expect(screen.queryByTestId('tags-from-video-pending')).toBeNull();
    await wait(30_000);
    expect(mockFromVideo).toHaveBeenCalledTimes(calls);
    unmount();
    mockFromVideo.mockReset().mockRejectedValue(new Error('offline'));
    render(<Harness video={VIDEO} />);
    await wait(10_000);
    expect(mockFromVideo).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('tags-from-video')).toBeNull();
  });

  it('refreshes when the text changes; a dismissed tag stays away', async () => {
    mockFromVideo.mockResolvedValue({ status: 'done', suggestions: found(['Fasting', 'title'], ['Hajj', 'title']) });
    const { rerender } = render(<Harness video={VIDEO} />);
    await wait(1300);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss Hajj' }));
    expect(items()).toEqual(['Fasting']);
    rerender(<Harness video={{ ...VIDEO, title: { en: 'Hajj', ar: '' } }} />);
    await wait(1300);
    expect(mockFromVideo).toHaveBeenLastCalledWith('c1', expect.objectContaining({ title: { en: 'Hajj' } }));
    expect(items()).toEqual(['Fasting']);
  });

  it('shows ten at a time, fills up as they are added, and "Add all" stops at 30 tags', async () => {
    mockFromVideo.mockResolvedValue({ status: 'done', suggestions: found(...Array.from({ length: 12 }, (_, i) => [`topic ${i}`, 'transcript'] as [string, 'transcript'])) });
    render(<Harness video={VIDEO} start={Array.from({ length: 21 }, (_, i) => `t${i}`)} />);
    await wait(1300);
    expect(items()).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: 'Add tag topic 0, From the transcript' }));
    expect(items()).toHaveLength(10);
    expect(items()).toContain('topic 10');
    fireEvent.click(screen.getByTestId('tags-from-video-add-all'));
    expect(chips()).toHaveLength(30);
  });

  it('a new upload sends its text only; nothing is asked for an empty form, a list of choices or an unused batch row', async () => {
    mockLang = 'ar';
    mockFromVideo.mockResolvedValue({ status: 'done', suggestions: [{ tag: 'صيام', language: 'ar', source: 'title' }] });
    const none = render(<><Harness video={{ title: { en: ' ' } }} /><Harness video={VIDEO} choices={['a']} testId="b" /><Harness video={VIDEO} lookWhenUsed testId="row" /></>);
    await wait(2000);
    expect(mockFromVideo).not.toHaveBeenCalled();
    fireEvent.focus(screen.getByTestId('row'));
    await wait(2000);
    expect(mockFromVideo).toHaveBeenCalledTimes(1);
    none.unmount();
    render(<Harness video={{ title: { ar: 'الصيام' }, description: {} }} />);
    await wait(1300);
    expect(mockFromVideo).toHaveBeenLastCalledWith('c1', { title: { ar: 'الصيام' }, tags: [] });
    expect(within(screen.getByRole('region', { name: 'من هذا المرئي' })).getByRole('button', { name: 'إضافة الوسم صيام, من العنوان' })).toBeInTheDocument();
  });
});
