import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang, isRTL: mockLang === 'ar',
  }),
}));
const mockValidate = jest.fn();
jest.mock('@/lib/api/subtitle-validation', () => ({ validateSubtitleFile: (...a: unknown[]) => mockValidate(...a) }));
jest.mock('@/lib/api/direct-upload', () => ({ uploadSubtitleDirect: jest.fn() }));
// The list itself is Radix's: a plain select gives the same values
jest.mock('@/components/ui/select', () => ({
  Select: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children: React.ReactNode }) => (
    <select data-testid="language" value={value} onChange={(e) => onValueChange(e.target.value)}><option value="" />{children}</select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value }: { value: string }) => <option value={value}>{value}</option>,
}));

import SubtitleUploadModal from '../SubtitleUploadModal';

const good = { valid: true, errors: [], warnings: [], preview: [{ startTime: '0', endTime: '1', text: 'السلام عليكم' }] };
const file = (name: string) => new File(['x'], name);
const show = () => render(<SubtitleUploadModal videoId="v1" channelId="c1" open onOpenChange={jest.fn()} />);
const pick = (f: File) => act(async () => { fireEvent.change(screen.getByTestId('subtitle-file-input'), { target: { files: [f] } }); });
const choose = (value: string) => fireEvent.change(screen.getByTestId('language'), { target: { value } });
const type = (value: string) => fireEvent.change(document.querySelector('#subtitle-language-tag')!, { target: { value } });
const upload = () => screen.getByTestId('subtitle-upload-submit');

describe('SubtitleUploadModal: a disabled Upload says what is missing', () => {
  beforeEach(() => { mockLang = 'en'; mockValidate.mockReset().mockResolvedValue(good); });

  it.each([
    ['en', 'Before you can upload: Choose a language · Choose a caption file', 'Before you can upload: Choose a language'],
    ['ar', 'قبل الرفع: اختر لغة · اختر ملف ترجمة', 'قبل الرفع: اختر لغة'],
  ] as const)('%s: everything at first, then what is left, then nothing', async (lang, all, left) => {
    mockLang = lang;
    show();
    expect(upload()).toBeDisabled();
    expect(upload()).toHaveAccessibleDescription(all);
    await pick(file('a.vtt'));
    expect(upload()).toHaveAccessibleDescription(left);
    expect(screen.getByTestId('subtitle-language-missing')).toBeVisible();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(left), { timeout: 2000 });
    choose('en');
    expect(upload()).toBeEnabled();
    expect(screen.queryByTestId('subtitle-upload-missing')).toBeNull();
    expect(screen.queryByTestId('subtitle-language-missing')).toBeNull();
    await waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement(), { timeout: 2000 });
  });

  it('another language: asks for its tag until that is one', async () => {
    show();
    await pick(file('a.vtt'));
    choose('custom');
    expect(document.querySelector('#subtitle-language-tag')).toHaveAccessibleDescription('Type a language tag, like ar or ar-EG');
    type('ar_');
    expect(upload()).toBeDisabled();
    type('ar_EG');
    expect(upload()).toBeEnabled();
  });

  it.each([
    ['en', 'cues', 'There are no captions in this file. It has to be SRT, VTT or SBV.', 'Before you can upload: Choose another caption file'],
    ['ar', 'cues', 'لا توجد ترجمة في هذا الملف. يجب أن يكون بصيغة SRT أو VTT أو SBV.', 'قبل الرفع: اختر ملف ترجمة آخر'],
    ['en', undefined, 'Some captions in this file have errors. Cue 2 ends before it starts', 'Before you can upload: Choose another caption file'],
    ['ar', undefined, 'في هذا الملف أسطر ترجمة بها أخطاء.', 'قبل الرفع: اختر ملف ترجمة آخر'],
  ] as const)('%s: a file that cannot be used (%s) says why, and to choose another', async (lang, problem, why, next) => {
    mockLang = lang;
    mockValidate.mockResolvedValue({ valid: false, problem, errors: ['Cue 2 ends before it starts'], warnings: [] });
    show();
    choose('en');
    await pick(file('a.vtt'));
    expect(screen.getByRole('alert')).toHaveTextContent(why);
    expect(upload()).toHaveAccessibleDescription(next);
    expect(upload()).toBeDisabled();
  });

  it('an earlier file’s check that ends last does not count for the file shown', async () => {
    let endFirst!: (r: unknown) => void;
    mockValidate.mockReturnValueOnce(new Promise((resolve) => { endFirst = resolve; }));
    show();
    choose('en');
    await pick(file('bad.vtt'));
    expect(upload()).toHaveAccessibleDescription('Before you can upload: Checking the caption file…');
    await pick(file('good.vtt'));
    expect(upload()).toBeEnabled();
    await act(async () => endFirst({ valid: false, errors: ['no'], warnings: [] }));
    expect(screen.getByText('good.vtt')).toBeVisible();
    expect(upload()).toBeEnabled();
  });
});
