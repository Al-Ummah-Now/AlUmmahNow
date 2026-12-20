import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import ChapterEditor, { type ChapterEditorHandle } from '../ChapterEditor';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));

jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000001' }));

it('a long chapter title is saved whole; one over the cap is refused with a clear message, never cut', async () => {
  // The page's one Save takes the chapters from the open editor
  const editor = createRef<ChapterEditorHandle>();
  Element.prototype.scrollIntoView = jest.fn();
  let taken: ReturnType<ChapterEditorHandle['take']> = null;
  const take = () => act(async () => { taken = editor.current!.take(); });
  render(<ChapterEditor ref={editor} videoDuration={60} />);
  const title = screen.getByTestId('chapter-title');
  expect(title).not.toHaveAttribute('maxlength');
  fireEvent.change(title, { target: { value: 'x'.repeat(1001) } });
  await take();
  expect(screen.getByTestId('chapter-title-error')).toHaveTextContent('A title can have up to 1,000 characters in each language.');
  expect(taken).toBeNull();

  fireEvent.change(title, { target: { value: 'x'.repeat(1000) } });
  await take();
  expect(taken).toEqual([expect.objectContaining({ title: 'x'.repeat(1000) })]);
  expect(screen.queryByTestId('chapter-title-error')).not.toBeInTheDocument();
});

it('a typed title takes its own direction, so it shows from its first word in either UI; an empty one keeps the page’s', () => {
  render(<ChapterEditor videoDuration={60} />);
  const title = screen.getByTestId('chapter-title');
  fireEvent.change(title, { target: { value: 'Introduction' } });
  expect(title).toHaveAttribute('dir', 'auto');
  fireEvent.change(title, { target: { value: '' } });
  expect(title).not.toHaveAttribute('dir');
});
