import { act, fireEvent, render, screen } from '@testing-library/react';
import ChapterEditor from '../ChapterEditor';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));

jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000001' }));

it('a long chapter title is saved whole; one over the cap is refused with a clear message, never cut', async () => {
  const onSave = jest.fn().mockResolvedValue(undefined);
  render(<ChapterEditor videoId="v" videoDuration={60} onSave={onSave} />);
  const title = screen.getByTestId('chapter-title');
  expect(title).not.toHaveAttribute('maxlength');
  fireEvent.change(title, { target: { value: 'x'.repeat(1001) } });
  await act(async () => { fireEvent.click(screen.getByTestId('chapter-save')); });
  expect(screen.getByTestId('chapter-title-error')).toHaveTextContent('A title can have up to 1,000 characters in each language.');
  expect(onSave).not.toHaveBeenCalled();

  fireEvent.change(title, { target: { value: 'x'.repeat(1000) } });
  await act(async () => { fireEvent.click(screen.getByTestId('chapter-save')); });
  expect(onSave).toHaveBeenCalledWith([expect.objectContaining({ title: 'x'.repeat(1000) })]);
  expect(screen.queryByTestId('chapter-title-error')).not.toBeInTheDocument();
});

it('a typed title takes its own direction, so it shows from its first word in either UI; an empty one keeps the page’s', () => {
  render(<ChapterEditor videoId="v" videoDuration={60} onSave={jest.fn()} />);
  const title = screen.getByTestId('chapter-title');
  fireEvent.change(title, { target: { value: 'Introduction' } });
  expect(title).toHaveAttribute('dir', 'auto');
  fireEvent.change(title, { target: { value: '' } });
  expect(title).not.toHaveAttribute('dir');
});
