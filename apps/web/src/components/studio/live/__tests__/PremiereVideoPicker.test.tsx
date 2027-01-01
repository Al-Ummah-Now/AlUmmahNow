import { act, fireEvent, render, screen } from '@testing-library/react';
import { EN_TRANSLATIONS as en } from '@/lib/i18n/translations/en';
import { PremiereVideoPicker } from '../PremiereVideoPicker';

const fetchContentPage = jest.fn();
jest.mock('@/lib/studio/content-client', () => ({ fetchContentPage: (...a: unknown[]) => fetchContentPage(...a) }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));

const draft = (id: string, extra = {}) => ({ id, title: `Lecture ${id}`, isDraft: true, isPublic: false, duration: 900, width: 1920, height: 1080, ...extra });
const options = () => screen.queryAllByRole('option').map((el) => el.getAttribute('data-option-id'));
const wait = (ms = 1000) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  jest.useFakeTimers();
  // The first page of drafts holds none that can premiere, the second has one
  fetchContentPage.mockReset().mockImplementation(async (_channel: string, { status, cursor }: { status: string; cursor?: string }) => {
    if (status !== 'drafts') return { items: [], cursor: null };
    return cursor ? { items: [draft('old')], cursor: null } : { items: [draft('empty', { duration: 0 })], cursor: 'c1' };
  });
  render(<PremiereVideoPicker channelId="ch" inputId="x" onPick={jest.fn()} />);
});
afterEach(() => jest.useRealTimers());

it('a page with nothing to premiere is not the end, opening the list or searching it', async () => {
  fireEvent.focus(screen.getByTestId('studio-premiere-video'));
  await wait();
  expect(options()).toEqual(['old']);
  expect(screen.queryByTestId('autocomplete-empty')).toBeNull();
  fetchContentPage.mockClear();
  fireEvent.change(screen.getByTestId('studio-premiere-video'), { target: { value: 'zz' } });
  expect(screen.getByTestId('autocomplete-loading')).toBeInTheDocument();
  await wait();
  expect(fetchContentPage.mock.calls.map(([, ask]) => [ask.status, ask.q, ask.cursor])).toContainEqual(['drafts', 'zz', 'c1']);
  expect(options()).toEqual(['old']);
});

it('a failed search is not "no matches"', async () => {
  fetchContentPage.mockRejectedValue(new Error('boom'));
  fireEvent.change(screen.getByTestId('studio-premiere-video'), { target: { value: 'zz' } });
  await wait();
  expect(screen.getByTestId('autocomplete-error')).toHaveTextContent(en.autocomplete.loadFailed);
  expect(screen.queryByTestId('autocomplete-no-matches')).toBeNull();
});
