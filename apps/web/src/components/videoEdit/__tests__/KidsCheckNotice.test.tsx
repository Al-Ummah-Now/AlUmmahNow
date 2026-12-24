/** The kids check in Studio: quiet while checking, the reasons and one way to ask when it is not shown, nothing else. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { CreatorKidsCheck } from '@al-ummah/shared-types';

let mockLang = 'en';
jest.mock('@/hooks/useLanguage', () => {
  const { getTranslations } = jest.requireActual('@/lib/i18n');
  return { useLanguage: () => ({ t: getTranslations(mockLang), lang: mockLang, locale: mockLang, isRTL: mockLang === 'ar' }) };
});
const mockGet = jest.fn();
const mockAsk = jest.fn();
const mockReport = jest.fn();
jest.mock('@/lib/api/kids-check-client', () => ({ getKidsCheck: (...a: unknown[]) => mockGet(...a), askKidsCheckAgain: (...a: unknown[]) => mockAsk(...a) }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: (...a: unknown[]) => mockReport(...a) }));

import { KidsCheckNotice } from '../KidsCheckNotice';

const base: CreatorKidsCheck = { state: 'checking', kidsCategory: true, reasons: [], canAskAgain: false, asked: false };
const refused: CreatorKidsCheck = {
  ...base, state: 'not_shown', canAskAgain: true,
  reasons: [{ code: 'violence', text: { en: 'Violence or frightening content', ar: 'عنف أو محتوى مخيف' }, quote: 'the <b>monster</b>', at: 75 }],
};
const show = async (check: CreatorKidsCheck | null, savedCount = 0) => {
  mockGet.mockResolvedValue(check);
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<KidsCheckNotice videoId="v1" channelId="c1" savedCount={savedCount} />); });
  return view;
};

describe('KidsCheckNotice', () => {
  beforeEach(() => { mockLang = 'en'; jest.clearAllMocks(); });

  it.each<[string, CreatorKidsCheck | null]>([
    ['the check could not be read', null],
    ['nothing is checked', { ...base, state: 'none' }],
    ['it is shown', { ...base, state: 'shown' }],
    ['only its mark makes it for kids', { ...refused, kidsCategory: false }],
  ])('says nothing when %s', async (_name, check) => {
    const { container } = await show(check);
    expect(container).toBeEmptyDOMElement();
  });

  it('says it is being checked, with nothing to press', async () => {
    await show(base);
    expect(screen.getByText('Being checked for the kids category')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([
    ['en', 'Waiting for a person to watch it', 'Being checked for the kids category'],
    ['ar', 'بانتظار أن يشاهده أحد المراجعين', 'يُفحص الآن لتصنيف الأطفال'],
  ])('once the check has ended without an answer it says a person will watch it, not that it is being checked (%s)', async (lang, title, checking) => {
    mockLang = lang;
    await show({ ...base, state: 'with_person' });
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.queryByText(checking)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByTestId('video-edit-kids-check')).toHaveAttribute('data-state', 'with_person');
  });

  it('lists the reasons with their time and words, as text', async () => {
    await show(refused);
    expect(screen.getByText('Not shown in the kids category')).toBeInTheDocument();
    const reason = screen.getByTestId('video-edit-kids-reason');
    expect(reason).toHaveTextContent('Violence or frightening content');
    expect(reason).toHaveTextContent('at 1:15');
    expect(reason).toHaveTextContent('the <b>monster</b>');
  });

  it('is in Arabic with Arabic digits', async () => {
    mockLang = 'ar';
    await show(refused);
    expect(screen.getByText('غير معروض في تصنيف الأطفال')).toBeInTheDocument();
    expect(screen.getByTestId('video-edit-kids-reason')).toHaveTextContent('عند ١:١٥');
  });

  it('asks once, then says a person will watch it', async () => {
    await show(refused);
    mockAsk.mockResolvedValue({ check: { ...refused, canAskAgain: false, asked: true } });
    await act(async () => void fireEvent.click(screen.getByTestId('video-edit-kids-ask')));
    expect(mockAsk).toHaveBeenCalledWith('v1', 'c1');
    expect(screen.getByTestId('video-edit-kids-asked')).toBeInTheDocument();
    expect(screen.queryByTestId('video-edit-kids-ask')).toBeNull();
  });

  it('a refused ask shows the state as it is now', async () => {
    await show(refused);
    mockAsk.mockResolvedValue({ check: null, status: 409 });
    mockGet.mockResolvedValue(base);
    await act(async () => void fireEvent.click(screen.getByTestId('video-edit-kids-ask')));
    expect(screen.getByTestId('video-edit-kids-check')).toHaveAttribute('data-state', 'checking');
    expect(mockReport).not.toHaveBeenCalled();
  });

  it('a failed ask says so, is reported, and can be tried again', async () => {
    await show(refused);
    mockAsk.mockResolvedValue({ check: null, status: 503 });
    await act(async () => void fireEvent.click(screen.getByTestId('video-edit-kids-ask')));
    expect(screen.getByTestId('video-edit-kids-ask-failed')).toBeInTheDocument();
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('video-edit-kids-ask')).toBeEnabled();
  });

  it('reads the state again after a save', async () => {
    const view = await show(refused);
    mockGet.mockResolvedValue(base);
    await act(async () => view.rerender(<KidsCheckNotice videoId="v1" channelId="c1" savedCount={1} />));
    expect(screen.getByTestId('video-edit-kids-check')).toHaveAttribute('data-state', 'checking');
  });
});
