/**
 * Studio → Design → Layout (wiki AUN-CHANNEL-DESIGN §7): without a layout the list is the sections in
 * their order and nothing is written; a block is added, edited (typing is one undo step), moved with
 * Alt+arrow keys (announced) and removed; sections move but are removed in Sections.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DEFAULT_CHANNEL_DESIGN, type ChannelDesignStudioView, type ChannelLayoutEntry } from '@al-ummah/shared-types';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { AR_TRANSLATIONS } from '@/lib/i18n/translations/ar';
import { DesignTab } from '../design/DesignTab';
import { parseFeatured, shownLayout } from '../design/LayoutEditor';

const getStudio = jest.fn();
const saveDraft = jest.fn();
jest.mock('@/lib/studio/design-client', () => {
  class DesignRequestError extends Error {
    constructor(readonly status: number, readonly code: string, readonly field: string | null = null) { super(code); }
  }
  return {
    DesignRequestError,
    getDesignStudio: (...a: unknown[]) => getStudio(...a),
    saveDesignDraft: (...a: unknown[]) => saveDraft(...a),
    publishDesign: jest.fn(),
    restoreDesign: jest.fn(),
    getDesignJob: jest.fn(),
  };
});
jest.mock('@/lib/studio/brand-client', () => ({ getBrandKit: jest.fn(async () => ({ kit: { colors: { primary: '', secondary: '' } } })) }));
jest.mock('@/lib/undo-toast', () => ({ showUndoToast: jest.fn() }));
let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: mockLang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS, lang: mockLang, locale: mockLang, isRTL: mockLang === 'ar', dir: mockLang === 'ar' ? 'rtl' : 'ltr' }),
}));
jest.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => ({ confirm: jest.fn(async () => true), dialog: null }) }));
jest.mock('@/components/common/AppLink', () => ({ __esModule: true, default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
jest.mock('../design/DesignPreview', () => ({
  DesignPreview: ({ home }: { home: string[] }) => <ol data-testid="design-preview">{home.map((h, i) => <li key={i}>{h}</li>)}</ol>,
  useDesignDerivation: () => null,
  shownColours: () => ({}),
}));
const SECTIONS = [
  { id: 'sec_videos', type: 'recent_uploads', title: 'Latest lessons', position: 0 },
  { id: 'sec_posts', type: 'community_posts', title: '', position: 1 },
];
jest.mock('@/lib/api/channel-sections', () => ({ listChannelSectionsPopulated: jest.fn(async () => SECTIONS) }));

const view = (over: Partial<ChannelDesignStudioView> = {}): ChannelDesignStudioView => ({
  entitled: true, upgrade: 'closed', draft: DEFAULT_CHANNEL_DESIGN, draftEtag: null, published: null, job: null, history: [], themes: [], ...over,
});
const names = () => screen.getAllByTestId('design-layout-entry').map((li) => within(li).getAllByText(/./)[0].textContent);
const lastLayout = () => (saveDraft.mock.calls.at(-1)![1] as { layout: ChannelLayoutEntry[] }).layout;

beforeEach(() => {
  jest.clearAllMocks();
  mockLang = 'en';
  saveDraft.mockImplementation(async (_c: string, draft: unknown) => ({ draft, etag: `e${saveDraft.mock.calls.length}` }));
});

describe('layout helpers', () => {
  it('without a layout: the sections in their order; a section the layout does not name follows', () => {
    expect(shownLayout(null, [{ id: 'b', position: 1 }, { id: 'a', position: 0 }])).toEqual([
      { kind: 'section', id: 's-1', sectionId: 'a' },
      { kind: 'section', id: 's-2', sectionId: 'b' },
    ]);
    const layout: ChannelLayoutEntry[] = [{ kind: 'section', id: 's-1', sectionId: 'a' }];
    expect(shownLayout(layout, [{ id: 'a' }, { id: 'new' }]).map((e) => (e.kind === 'section' ? e.sectionId : ''))).toEqual(['a', 'new']);
  });

  it('a featured item from a pasted link or a bare id', () => {
    expect(parseFeatured('https://alummahnow.net/en/video/vid_12')).toEqual({ kind: 'video', id: 'vid_12' });
    expect(parseFeatured('https://alummahnow.net/ar/playlist/pl_9/')).toEqual({ kind: 'playlist', id: 'pl_9' });
    expect(parseFeatured('https://alummahnow.net/watch?v=vid_3')).toEqual({ kind: 'video', id: 'vid_3' });
    expect(parseFeatured('vid_12')).toEqual({ id: 'vid_12' });
    expect(parseFeatured('not a link at all')).toBeNull();
  });
});

describe('Studio Design › Layout', () => {
  it('lists the sections as they are and writes nothing until a change', async () => {
    getStudio.mockResolvedValue(view());
    render(<DesignTab channelId="ch1" />);
    await waitFor(() => expect(names()).toEqual(['Latest lessons', 'Community posts']));
    expect(screen.getByTestId('design-layout-as-sections')).toBeInTheDocument();
    // Sections move, but are removed in Sections
    expect(within(screen.getAllByTestId('design-layout-entry')[0]).queryByTestId('design-layout-remove')).toBeNull();
    expect(saveDraft).not.toHaveBeenCalled();
  });

  it('adds a block, typing in it is one undo step, Alt+↑ moves it (announced), and it can be removed', async () => {
    jest.useFakeTimers();
    getStudio.mockResolvedValue(view());
    render(<DesignTab channelId="ch1" />);
    await act(async () => { await Promise.resolve(); });
    await waitFor(() => expect(screen.getAllByTestId('design-layout-entry')).toHaveLength(2));

    fireEvent.change(screen.getByTestId('design-layout-add-type'), { target: { value: 'quote' } });
    fireEvent.click(screen.getByTestId('design-layout-add'));
    expect(screen.getByTestId('design-layout-status')).toHaveTextContent('Quote added.');
    const text = screen.getByTestId('design-field-text');
    fireEvent.change(text, { target: { value: 'S' } });
    fireEvent.change(text, { target: { value: 'Seek' } });
    fireEvent.change(text, { target: { value: 'Seek knowledge' } });
    await act(async () => { jest.advanceTimersByTime(800); });
    await waitFor(() => expect(saveDraft).toHaveBeenCalled());
    const saved = lastLayout();
    expect(saved.map((e) => e.kind)).toEqual(['section', 'section', 'block']);
    expect(saved[2]).toMatchObject({ kind: 'block', block: { type: 'quote', text: 'Seek knowledge' } });

    // One Undo removes the typing, not one letter
    fireEvent.click(screen.getByTestId('design-undo'));
    expect((screen.getByTestId('design-field-text') as HTMLTextAreaElement).value).toBe('');

    const handles = screen.getAllByRole('button', { name: /^Drag to move/ });
    fireEvent.keyDown(handles[2], { key: 'ArrowUp', altKey: true });
    expect(names()).toEqual(['Latest lessons', 'Quote', 'Community posts']);
    expect(screen.getByTestId('design-layout-status')).toHaveTextContent('Quote moved to position 2 of 3.');

    fireEvent.click(within(screen.getAllByTestId('design-layout-entry')[1]).getByTestId('design-layout-remove'));
    expect(names()).toEqual(['Latest lessons', 'Community posts']);
    expect(screen.getByTestId('design-layout-status')).toHaveTextContent('Quote removed. Undo brings it back.');
    jest.useRealTimers();
  });

  it('a link that is not https says so', async () => {
    getStudio.mockResolvedValue(view({ draft: { ...DEFAULT_CHANNEL_DESIGN, layout: [] } }));
    render(<DesignTab channelId="ch1" />);
    fireEvent.change(await screen.findByTestId('design-layout-add-type'), { target: { value: 'cta' } });
    fireEvent.click(screen.getByTestId('design-layout-add'));
    fireEvent.change(screen.getByTestId('design-field-url'), { target: { value: 'http://example.org' } });
    expect(screen.getByTestId('design-field-url')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('Use a full link that starts with https://')).toBeInTheDocument();
  });

  it('speaks Arabic, without «فيديو»', async () => {
    mockLang = 'ar';
    getStudio.mockResolvedValue(view());
    render(<DesignTab channelId="ch1" />);
    const layout = await screen.findByTestId('design-layout');
    expect(layout).toHaveTextContent('التخطيط');
    const options = [...(screen.getByTestId('design-layout-add-type') as HTMLSelectElement).options].map((o) => o.text);
    expect(options).toContain('مرئي أو قائمة تشغيل مميزة');
    expect(layout.textContent).not.toMatch(/فيديو/);
  });
});
